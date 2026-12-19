import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError, RetryableError } from "@/lib/errors";
import { authorizeExternalAction } from "../automation/guard";
import { getSettings } from "../automation/settings";
import { notify } from "../notifications/notify";
import { adapterFor, type FulfillmentPayload } from "./adapter";
import { signedLabelUrl } from "./label-links";
import { connectorContext, connectorFor } from "./connectors";
import { decryptJson } from "@/lib/crypto";
import type { TtsRecipient } from "../tiktok/types";

/** Recipient for connectors whose order API requires it. Only reached for suppliers approved for customer data. */
function recipientOf(enc: string | null): TtsRecipient | null {
  return decryptJson<TtsRecipient>(enc);
}
import { domesticSourceReady, supplierSkuForAssignment } from "../inventory/routing-policy";
import type { AssignmentStatus, PackageStatus } from "@/generated/prisma/enums";

function appUrl() {
  return process.env.APP_URL ?? "http://localhost:3000";
}

export async function buildPayload(assignmentId: string): Promise<FulfillmentPayload> {
  const a = await prisma.fulfillmentAssignment.findUniqueOrThrow({
    where: { id: assignmentId },
    include: { package: { include: { warehouse: true, lines: { where: { status: "ACTIVE" }, include: { variant: { include: { supplierCatalogItem: true, product: true, offers: { include: { catalogItem: true } } } } } } } } },
  });
  const pkg = a.package;
  const grouped = new Map<string, FulfillmentPayload["items"][number]>();
  for (const l of pkg.lines) {
    const v = l.variant!;
    const key = v.sku;
    const prev = grouped.get(key);
    if (prev) prev.quantity += l.quantity;
    else grouped.set(key, {
      sku: v.sku,
      // The SKU this supplier knows the item by: its own source for this SKU, never another supplier's code.
      supplierSku: v.offers.find((o) => o.catalogItem.supplierId === a.supplierId && o.warehouseId === pkg.warehouseId)?.catalogItem.supplierSku
        ?? v.offers.find((o) => o.catalogItem.supplierId === a.supplierId)?.catalogItem.supplierSku
        ?? supplierSkuForAssignment(v.supplierCatalogItem, a.supplierId),
      title: `${v.product.name} — ${v.title}`,
      quantity: l.quantity,
      imageUrl: v.imageUrl ?? v.product.imageUrl,
      specs: [v.widthMm ? `${v.widthMm}mm` : null, v.lengthIn ? `${v.lengthIn}in` : null, v.finish, v.material, v.stoneType].filter(Boolean).join(" · "),
    });
  }
  const link = pkg.labelStorageKey && ["API", "WEBHOOK"].includes(a.method) ? signedLabelUrl(appUrl(), a.id) : null;
  return {
    assignmentId: a.id,
    packageRef: pkg.id,
    shipBy: pkg.shipByDeadline?.toISOString() ?? null,
    simulated: pkg.isSimulated,
    warehouse: { id: pkg.warehouse.id, name: pkg.warehouse.name },
    items: [...grouped.values()],
    label: { trackingNumber: pkg.trackingNumber, carrier: pkg.shippingProvider, downloadUrl: link?.url ?? (pkg.labelStorageKey ? `${appUrl()}/portal/assignments/${a.id}` : null), expiresAt: link?.expiresAt.toISOString() ?? null },
    packing: {
      weightGrams: pkg.weightGrams,
      dimensionsCm: pkg.lengthCm ? `${pkg.lengthCm}x${pkg.widthCm}x${pkg.heightCm}` : null,
      instructions: "Pack exactly the listed SKUs and quantities in one package. Attach only this label. Do not mark as shipped — carrier scan confirms shipment.",
    },
  };
}

/** Sends a finalized, labeled package to its supplier through the supplier's adapter. */
export async function dispatchToSupplier(packageId: string) {
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { packageId }, include: { supplier: true, package: { include: { warehouse: true, lines: { where: { status: "ACTIVE" }, include: { order: true, variant: true } } } } } });
  if (!a || !["PENDING", "FAILED"].includes(a.status)) return "SKIPPED";
  if (["CANCELLED", "EXCEPTION"].includes(a.package.status)) return "SKIPPED";
  if (!a.package.labelStorageKey) throw new RetryableError("Shipping label not stored yet", MINUTE);

  const decision = await authorizeExternalAction({ kind: "SUPPLIER_DISPATCH", entityType: "Package", entityId: packageId, summary: `Send package ${packageId.slice(-6)} to ${a.supplier.name}`, coveredBy: ["LABEL_PURCHASE"] });
  const simulated = decision.simulated || a.package.isSimulated;
  if (!simulated) {
    const s = a.supplier;
    if (!s.partnershipConfirmed || s.integrationStatus !== "ACTIVE") throw new PermanentError(`Supplier ${s.name} is not an onboarded, ACTIVE partner`);
    if (!s.approvedForCustomerData) throw new PermanentError(`Supplier ${s.name} is not approved to receive customer shipping documents`);
    const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: a.package.shopId } });
    if (!shop.isMock) {
      if (a.package.warehouse.supplierId !== s.id || !domesticSourceReady({ ...a.package.warehouse, supplier: s })) throw new PermanentError("Supplier assignment is not at an approved active US warehouse");
      if (a.package.lines.length === 0 || a.package.lines.some((l) => l.order.tiktokWarehouseId !== a.package.warehouse.tiktokWarehouseId || l.order.isOnHold || !["READY_TO_FULFILL", "IN_FULFILLMENT"].includes(l.order.internalStatus))) throw new PermanentError("Package has an invalid ship-from assignment or an order no longer ready to ship");
    }
  }
  // Atomic claim: of any concurrent dispatches for this assignment, exactly one may send.
  // (Second layer: CJ dedupes by orderNumber; webhook/API adapters send an Idempotency-Key.)
  const claim = await prisma.fulfillmentAssignment.updateMany({ where: { id: a.id, status: a.status, dispatchAttempts: a.dispatchAttempts }, data: { dispatchAttempts: { increment: 1 } } });
  if (claim.count !== 1) return "CONTENDED";
  const payload = await buildPayload(a.id);
  // A supplier-specific connector (e.g. CJ) submits the order itself; otherwise the generic adapter
  // for the integration method (portal / webhook / REST API / file / manual). Demo never calls out.
  const connector = connectorFor(a.supplier);
  const useConnector = !simulated && Boolean(connector.submitOrder);
  const adapter = adapterFor(a.method, simulated);
  try {
    const r = useConnector
      ? await connector.submitOrder!(connectorContext(a.supplier), { payload, recipient: recipientOf(a.package.lines[0]?.order.recipientEnc ?? null) })
      : await adapter.send(a.supplier, payload);
    const s = await getSettings();
    await prisma.$transaction([
      prisma.fulfillmentAssignment.update({ where: { id: a.id }, data: { status: "SENT", sentAt: clock.now(), ackDueAt: new Date(clock.ms() + s.supplierAckTimeoutMinutes * MINUTE), externalRef: r.externalRef ?? a.externalRef, isSimulated: simulated } }),
      prisma.package.updateMany({ where: { id: packageId, status: "LABEL_PURCHASED" }, data: { status: "SUPPLIER_NOTIFIED" } }),
    ]);
    await audit({ actorType: "SYSTEM", action: "supplier.dispatched", entityType: "FulfillmentAssignment", entityId: a.id, metadata: { supplier: a.supplier.slug, method: a.method, connector: useConnector ? connector.key : "generic", simulated, note: r.note } });
    if (a.method === "MANUAL" && !simulated) {
      await notify({ type: "supplier.manual_dispatch", severity: "WARNING", title: "Manual fulfillment needed", body: `Forward package ${packageId} to ${a.supplier.name} (no automated integration).`, entityType: "Package", entityId: packageId, dedupeKey: `manual:${a.id}` });
    }
    return "SENT";
  } catch (err) {
    if (err instanceof PermanentError) {
      await prisma.fulfillmentAssignment.update({ where: { id: a.id }, data: { status: "FAILED", rejectionReason: err.message.slice(0, 300) } });
      await notify({ type: "fulfillment.failed", severity: "CRITICAL", title: "Supplier dispatch failed", body: `Package ${packageId} → ${a.supplier.name}: ${err.message}`, entityType: "Package", entityId: packageId, dedupeKey: `dispatch-failed:${a.id}` });
    }
    throw err;
  }
}

export async function cancelSupplierAssignment(packageId: string, reason = "Order cancelled") {
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { packageId }, include: { supplier: true } });
  if (!a || ["CANCELLED", "HANDED_OFF"].includes(a.status)) return;
  if (a.status !== "PENDING") {
    const connector = connectorFor(a.supplier);
    if (!a.isSimulated && connector.cancelOrder && a.externalRef) await connector.cancelOrder(connectorContext(a.supplier), a.externalRef);
    else await adapterFor(a.method, a.isSimulated).cancel(a.supplier, a.id, a.externalRef, reason);
  }
  await prisma.fulfillmentAssignment.update({ where: { id: a.id }, data: { status: "CANCELLED", rejectionReason: reason } });
  await audit({ action: "supplier.assignment_cancelled", entityType: "FulfillmentAssignment", entityId: a.id, metadata: { reason } });
}

// ───────── Supplier-side updates (portal actions and inbound supplier webhooks) ─────────

export type SupplierAction = "ACKNOWLEDGE" | "START_PACKING" | "PACKED" | "HANDED_OFF" | "REJECT";

const TRANSITIONS: Record<SupplierAction, { from: AssignmentStatus[]; to: AssignmentStatus; pkg: PackageStatus | null }> = {
  ACKNOWLEDGE: { from: ["SENT"], to: "ACKNOWLEDGED", pkg: "SUPPLIER_ACKNOWLEDGED" },
  START_PACKING: { from: ["SENT", "ACKNOWLEDGED"], to: "PACKING", pkg: "PACKING" },
  PACKED: { from: ["ACKNOWLEDGED", "PACKING"], to: "PACKED", pkg: "PACKED" },
  // Handoff is the supplier's claim. Only a carrier scan marks the package IN_TRANSIT.
  HANDED_OFF: { from: ["PACKED"], to: "HANDED_OFF", pkg: "AWAITING_COLLECTION" },
  REJECT: { from: ["SENT", "ACKNOWLEDGED", "PACKING"], to: "REJECTED", pkg: "EXCEPTION" },
};
const NO_REGRESS: PackageStatus[] = ["IN_TRANSIT", "DELIVERED", "RETURNED", "LOST", "CANCELLED"];

export type SupplierActor = { supplierId: string; userId?: string; via: "PORTAL" | "WEBHOOK" | "STAFF" };

export async function applySupplierAction(assignmentId: string, actor: SupplierActor, action: SupplierAction, note?: string) {
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { id: assignmentId }, include: { package: true, supplier: true } });
  // Isolation: a supplier can only touch its own assignments. Unknown and foreign ids look identical.
  if (!a || a.supplierId !== actor.supplierId) throw new ForbiddenError("Assignment not found");
  if (a.status === "CANCELLED") throw new PermanentError("Assignment was cancelled — do not ship");
  const t = TRANSITIONS[action];
  if (a.status === t.to) return a; // idempotent repeat
  if (!t.from.includes(a.status)) throw new PermanentError(`Cannot ${action} from ${a.status}`);
  const now = clock.now();
  await prisma.$transaction(async (tx) => {
    const upd = await tx.fulfillmentAssignment.updateMany({
      where: { id: a.id, status: a.status },
      data: {
        status: t.to,
        ...(action === "ACKNOWLEDGE" ? { acknowledgedAt: now } : {}),
        ...(action === "PACKED" ? { packedAt: now } : {}),
        ...(action === "HANDED_OFF" ? { handedOffAt: now } : {}),
        ...(action === "REJECT" ? { rejectionReason: (note ?? "Rejected by supplier").slice(0, 300) } : {}),
      },
    });
    if (upd.count !== 1) throw new RetryableError("Assignment changed concurrently");
    if (t.pkg && !NO_REGRESS.includes(a.package.status)) {
      await tx.package.update({ where: { id: a.packageId }, data: { status: t.pkg, ...(action === "REJECT" ? { exceptionReason: `Supplier rejected: ${note ?? ""}`.slice(0, 300) } : {}) } });
    }
    await audit({ actorUserId: actor.userId ?? null, actorType: actor.via === "WEBHOOK" ? "SUPPLIER" : "USER", action: `supplier.${action.toLowerCase()}`, entityType: "FulfillmentAssignment", entityId: a.id, metadata: { via: actor.via, note } }, tx);
  });
  if (action === "REJECT") {
    await notify({ type: "supplier.rejected", severity: "CRITICAL", title: "Supplier rejected fulfillment", body: `${a.supplier.name} rejected package ${a.packageId}: ${note ?? "no reason given"}`, entityType: "Package", entityId: a.packageId, dedupeKey: `rejected:${a.id}` });
  }
  return prisma.fulfillmentAssignment.findUniqueOrThrow({ where: { id: a.id } });
}

export async function reportFulfillmentIssue(assignmentId: string, actor: SupplierActor, issue: { type: "OUT_OF_STOCK" | "DAMAGED" | "WRONG_ITEM" | "LABEL_PROBLEM" | "OTHER"; sku?: string; description: string }) {
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { id: assignmentId }, include: { supplier: true } });
  if (!a || a.supplierId !== actor.supplierId) throw new ForbiddenError("Assignment not found");
  const created = await prisma.fulfillmentIssue.create({ data: { assignmentId, type: issue.type, sku: issue.sku?.slice(0, 64), description: issue.description.slice(0, 1000), reportedById: actor.userId } });
  if (["OUT_OF_STOCK", "DAMAGED", "WRONG_ITEM", "LABEL_PROBLEM"].includes(issue.type)) {
    await prisma.package.updateMany({ where: { id: a.packageId, status: { notIn: NO_REGRESS } }, data: { status: "EXCEPTION", exceptionReason: `${issue.type}: ${issue.description}`.slice(0, 300) } });
  }
  await notify({ type: "fulfillment.issue", severity: issue.type === "OTHER" ? "WARNING" : "CRITICAL", title: `Supplier reported ${issue.type.replace(/_/g, " ").toLowerCase()}`, body: `${a.supplier.name}, package ${a.packageId}${issue.sku ? `, SKU ${issue.sku}` : ""}: ${issue.description}`, entityType: "Package", entityId: a.packageId });
  await audit({ actorUserId: actor.userId ?? null, actorType: "SUPPLIER", action: "supplier.issue_reported", entityType: "FulfillmentAssignment", entityId: assignmentId, metadata: { type: issue.type, sku: issue.sku } });
  return created;
}

export async function addFulfillmentEvidence(assignmentId: string, actor: SupplierActor, ev: { kind: "PHOTO" | "SCAN" | "NOTE"; storageKey?: string; note?: string }) {
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { id: assignmentId } });
  if (!a || a.supplierId !== actor.supplierId) throw new ForbiddenError("Assignment not found");
  return prisma.fulfillmentEvidence.create({ data: { assignmentId, kind: ev.kind, storageKey: ev.storageKey, note: ev.note?.slice(0, 1000), uploadedById: actor.userId } });
}

/** Scheduled: suppliers that haven't acknowledged in time get one resend, then escalation. */
export async function checkSupplierTimeouts() {
  const overdue = await prisma.fulfillmentAssignment.findMany({ where: { status: "SENT", ackDueAt: { lt: clock.now() } }, include: { supplier: true } });
  for (const a of overdue) {
    if (a.dispatchAttempts < 2) {
      await prisma.fulfillmentAssignment.update({ where: { id: a.id }, data: { status: "PENDING" } });
      await dispatchToSupplier(a.packageId).catch(() => undefined);
    } else {
      await notify({ type: "supplier.ack_timeout", severity: "CRITICAL", title: "Supplier has not acknowledged", body: `${a.supplier.name} has not acknowledged package ${a.packageId} after ${a.dispatchAttempts} attempts. Contact the supplier or reassign.`, entityType: "Package", entityId: a.packageId, dedupeKey: `ack-timeout:${a.id}` });
    }
  }
  return overdue.length;
}
