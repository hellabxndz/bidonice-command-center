import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ParkedError, PermanentError, RateLimitedError, RetryableError, TimeoutError } from "@/lib/errors";
import { authorizeExternalAction, markApprovalConsumed } from "../automation/guard";
import { getSettings } from "../automation/settings";
import { actionGateway } from "../tiktok/gateway";
import { TikTokBusinessError, TikTokPermissionError } from "../tiktok/errors";
import { enqueue } from "../jobs/queue";
import { notify } from "../notifications/notify";
import { storage } from "../storage";
import { domesticSourceReady } from "../inventory/routing-policy";
import type { ShipPackageResult } from "../tiktok/types";

/**
 * Shipping label purchase with duplicate-charge protection:
 *  1. A package can only enter IN_FLIGHT from NONE or FAILED via an atomic conditional update,
 *     so two workers can never buy concurrently.
 *  2. Any ambiguous outcome (timeout, network error, 5xx) moves the package to
 *     NEEDS_VERIFICATION. Before ANY further purchase attempt, TikTok is asked whether a label
 *     already exists for those line items. Only a confirmed "no label" allows a retry.
 *  3. LabelPurchaseAttempt.successMarker is UNIQUE per package, so the database itself refuses
 *     to record a second successful purchase.
 * Labels are never generated locally; tracking numbers only come from TikTok (or "SIM-" in DEMO).
 */
export type LabelOutcome = "PURCHASED" | "ALREADY_PURCHASED" | "RECOVERED" | "NEEDS_VERIFICATION" | "SKIPPED" | "CONTENDED" | "AWAITING_APPROVAL";

const ACTIVE_FOR_LABEL = ["FINALIZED", "LABEL_PENDING_APPROVAL"];

async function loadPackage(packageId: string) {
  return prisma.package.findUnique({
    where: { id: packageId },
    include: { lines: { where: { status: "ACTIVE" }, include: { order: true, variant: true } }, warehouse: true, supplier: true, labelAttempts: { orderBy: { attemptNumber: "desc" }, take: 1 } },
  });
}

export async function purchaseLabel(packageId: string): Promise<LabelOutcome> {
  let pkg = await loadPackage(packageId);
  if (!pkg) return "SKIPPED";
  if (pkg.labelState === "PURCHASED") return "ALREADY_PURCHASED";
  if (pkg.labelState === "IN_FLIGHT" || pkg.labelState === "NEEDS_VERIFICATION") {
    const v = await verifyLabel(packageId);
    if (v === "RECOVERED") return "RECOVERED";
    if (v === "PENDING") throw new RetryableError("Previous label request still settling; will verify again", 2 * MINUTE);
    pkg = (await loadPackage(packageId))!;
  }
  if (!ACTIVE_FOR_LABEL.includes(pkg.status)) return "SKIPPED";
  if (pkg.lines.length === 0) {
    await prisma.package.update({ where: { id: packageId }, data: { status: "CANCELLED" } });
    return "SKIPPED";
  }
  // Never buy a label for anything TikTok no longer considers shippable.
  const blocked = pkg.lines.find((l) => !["IN_FULFILLMENT", "READY_TO_FULFILL"].includes(l.order.internalStatus) || l.order.isOnHold);
  if (blocked) {
    await prisma.package.update({ where: { id: packageId }, data: { status: "EXCEPTION", exceptionReason: `Order ${blocked.order.tiktokOrderId} is ${blocked.order.internalStatus}; label not purchased` } });
    return "SKIPPED";
  }

  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pkg.shopId } });
  const settings = await getSettings();
  const readSimulated = settings.mode === "DEMO" || shop.isMock;
  const primary = pkg.lines[0].order;
  const lineItemIds = pkg.lines.map((l) => l.tiktokLineItemId);
  const dims = { lengthCm: pkg.lengthCm ?? 23, widthCm: pkg.widthCm ?? 15, heightCm: pkg.heightCm ?? 3 };
  const weightGrams = pkg.weightGrams ?? 100;

  const services = await actionGateway(shop, readSimulated).getEligibleShippingServices(primary.tiktokOrderId, { lineItemIds, weightGrams, dims });
  if (services.length === 0) throw new RetryableError("No eligible TikTok shipping services returned for package");
  const service = [...services].sort((a, b) => a.price_cents - b.price_cents)[0];

  let decision;
  try {
    decision = await authorizeExternalAction({
      kind: "LABEL_PURCHASE",
      entityType: "Package",
      entityId: packageId,
      amountCents: service.price_cents,
      summary: `Buy ${service.name} label for package ${packageId.slice(-6)} (${pkg.lines.length} item(s), ${weightGrams} g) — est. $${(service.price_cents / 100).toFixed(2)}`,
    });
  } catch (e) {
    if (e instanceof ParkedError && e.message.startsWith("Awaiting owner approval")) {
      await prisma.package.update({ where: { id: packageId }, data: { status: "LABEL_PENDING_APPROVAL" } });
    }
    throw e;
  }

  if (!decision.simulated) {
    // Real money: enforce ship-from and supplier onboarding.
    if (!pkg.warehouse.isApprovedShipFrom || !pkg.warehouse.tiktokWarehouseId) throw new PermanentError(`Warehouse ${pkg.warehouse.name} is not an approved ship-from location mapped to a TikTok warehouse`);
    const mismatch = pkg.lines.find((l) => l.order.tiktokWarehouseId && l.order.tiktokWarehouseId !== pkg!.warehouse.tiktokWarehouseId);
    if (mismatch) throw new PermanentError(`Order ${mismatch.order.tiktokOrderId} must ship from TikTok warehouse ${mismatch.order.tiktokWarehouseId}, but package is at ${pkg.warehouse.name}`);
    if (!pkg.supplier.partnershipConfirmed || pkg.supplier.integrationStatus !== "ACTIVE") throw new PermanentError(`Supplier ${pkg.supplier.name} is not an onboarded, ACTIVE partner`);
    if (!shop.isMock) {
      if (pkg.warehouse.supplierId !== pkg.supplierId || !domesticSourceReady({ ...pkg.warehouse, supplier: pkg.supplier })) throw new PermanentError("Cannot purchase a real label for a non-approved or inactive US fulfillment source");
      // TikTok requires shipping from the warehouse it assigned to each order.
      if (pkg.lines.some((l) => l.order.tiktokWarehouseId !== pkg!.warehouse.tiktokWarehouseId)) throw new PermanentError("Cannot purchase a real label: an order's TikTok ship-from warehouse is missing or does not match this package's warehouse");
    }
  }

  // Atomic claim: only one worker can move NONE/FAILED -> IN_FLIGHT.
  const claimed = await prisma.package.updateMany({ where: { id: packageId, labelState: { in: ["NONE", "FAILED"] }, status: { in: ACTIVE_FOR_LABEL as never } }, data: { labelState: "IN_FLIGHT", version: { increment: 1 } } });
  if (claimed.count !== 1) return "CONTENDED";
  const attemptNumber = (pkg.labelAttempts[0]?.attemptNumber ?? 0) + 1;
  // The quoted price is stored up front so a label recovered after an ambiguous timeout still
  // carries its cost (otherwise estimated profit would be overstated until settlement).
  const attempt = await prisma.labelPurchaseAttempt.create({ data: { packageId, attemptNumber, state: "STARTED", simulated: decision.simulated, costCents: service.price_cents } });

  const gw = actionGateway(shop, decision.simulated);
  let res: ShipPackageResult;
  try {
    res = await gw.shipPackage({ orderId: primary.tiktokOrderId, tiktokPackageId: pkg.tiktokPackageId ?? undefined, lineItemIds, shippingServiceId: service.id, weightGrams, dims });
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 500) : String(err);
    const definitelyNotPurchased = err instanceof RateLimitedError || err instanceof TikTokBusinessError || err instanceof TikTokPermissionError;
    if (definitelyNotPurchased) {
      await prisma.labelPurchaseAttempt.update({ where: { id: attempt.id }, data: { state: "FAILED", error: msg, finishedAt: clock.now() } });
      await prisma.package.update({ where: { id: packageId }, data: { labelState: "FAILED", exceptionReason: `Label purchase failed: ${msg}` } });
      if (!(err instanceof RateLimitedError)) {
        await notify({ type: "shipping.label_failed", severity: "CRITICAL", title: "Shipping label purchase failed", body: `Package ${packageId}: ${msg}`, entityType: "Package", entityId: packageId, dedupeKey: `label-failed:${packageId}:${attemptNumber}` });
      }
      throw err;
    }
    // Timeout / network / 5xx: outcome unknown. Do NOT retry blindly.
    await prisma.labelPurchaseAttempt.update({ where: { id: attempt.id }, data: { state: "TIMEOUT", error: msg, finishedAt: clock.now() } });
    await prisma.package.update({ where: { id: packageId }, data: { labelState: "NEEDS_VERIFICATION" } });
    await enqueue("label.verify", { packageId }, { delayMs: MINUTE, idempotencyKey: `label.verify:${packageId}`, priority: 40 });
    await audit({ action: "label.ambiguous_outcome", entityType: "Package", entityId: packageId, metadata: { attemptNumber, error: msg } });
    return "NEEDS_VERIFICATION";
  }
  await recordLabelSuccess(packageId, attempt.id, res, decision.simulated, "SUCCEEDED");
  return "PURCHASED";
}

async function recordLabelSuccess(packageId: string, attemptId: string, res: ShipPackageResult, simulated: boolean, state: "SUCCEEDED" | "RECOVERED") {
  await prisma.$transaction(async (tx) => {
    const attemptRow = await tx.labelPurchaseAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const costCents = res.costCents ?? attemptRow.costCents; // actual charge, else the quote made for this attempt
    await tx.labelPurchaseAttempt.update({ where: { id: attemptId }, data: { state, successMarker: packageId, costCents, externalRef: res.packageId, finishedAt: clock.now() } });
    // The TikTok package the label was created on is authoritative for this package. Another of our
    // packages may still hold that id only as a stale pre-label reference (e.g. items of one TikTok
    // package split between suppliers): release it there. Two LABELLED packages on one TikTok package
    // would be a real conflict — never resolved silently.
    const conflicting = await tx.package.findFirst({ where: { tiktokPackageId: res.packageId, NOT: { id: packageId } } });
    const realConflict = Boolean(conflicting && conflicting.labelState === "PURCHASED");
    if (conflicting && !realConflict) await tx.package.update({ where: { id: conflicting.id }, data: { tiktokPackageId: null } });
    await tx.package.update({
      where: { id: packageId },
      data: {
        labelState: "PURCHASED",
        status: "LABEL_PURCHASED",
        trackingNumber: res.trackingNumber,
        shippingProvider: res.shippingProvider,
        labelCostCents: costCents,
        labelPurchasedAt: clock.now(),
        tiktokPackageId: realConflict ? undefined : res.packageId,
        isSimulated: simulated,
        exceptionReason: null,
        version: { increment: 1 },
      },
    });
    if (realConflict) {
      await notify({ type: "shipping.package_conflict", severity: "CRITICAL", title: "Two packages report the same TikTok package", body: `Package ${packageId} and ${conflicting!.id} both have labels on TikTok package ${res.packageId}. Check both in Seller Center before shipping.`, entityType: "Package", entityId: packageId, dedupeKey: `pkg-conflict:${res.packageId}` }, tx);
    }
    await markApprovalConsumed("LABEL_PURCHASE", packageId, tx);
    await audit({ action: state === "RECOVERED" ? "label.recovered" : "label.purchased", entityType: "Package", entityId: packageId, metadata: { costCents, costSource: res.costCents != null ? "response" : costCents != null ? "quote" : "unknown", simulated, provider: res.shippingProvider } }, tx);
  });
  await enqueue("label.document", { packageId }, { idempotencyKey: `label.document:${packageId}`, priority: 45 });
}

/**
 * Asks TikTok whether a label exists for the package's line items. Returns RECOVERED if it does
 * (records it, no second purchase), NOT_FOUND if confirmed absent, PENDING if too early to tell.
 */
export async function verifyLabel(packageId: string): Promise<"RECOVERED" | "NOT_FOUND" | "PENDING" | "NOT_APPLICABLE"> {
  const pkg = await loadPackage(packageId);
  if (!pkg || !["IN_FLIGHT", "NEEDS_VERIFICATION"].includes(pkg.labelState)) return "NOT_APPLICABLE";
  const last = pkg.labelAttempts[0];
  if (pkg.labelState === "IN_FLIGHT" && last && clock.ms() - last.startedAt.getTime() < 2 * MINUTE) return "PENDING";
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pkg.shopId } });
  const gw = actionGateway(shop, last?.simulated ?? pkg.isSimulated);
  const primary = pkg.lines[0]?.order;
  const allLines = await prisma.orderLine.findMany({ where: { packageId }, select: { tiktokLineItemId: true } });
  const found = primary ? await gw.findPackageForLineItems(primary.tiktokOrderId, allLines.map((l) => l.tiktokLineItemId)) : null;
  if (found?.tracking_number) {
    const attemptId = last?.id ?? (await prisma.labelPurchaseAttempt.create({ data: { packageId, attemptNumber: 1, state: "STARTED", simulated: pkg.isSimulated } })).id;
    await recordLabelSuccess(packageId, attemptId, { packageId: found.id, trackingNumber: found.tracking_number, shippingProvider: found.shipping_provider_name ?? "TikTok Shipping", costCents: null }, last?.simulated ?? pkg.isSimulated, "RECOVERED");
    // The response that carried the actual charge was lost; the attempt's quoted price is used for
    // estimates and TikTok settlement data supplies the authoritative charge for realized profit.
    return "RECOVERED";
  }
  if (last) await prisma.labelPurchaseAttempt.update({ where: { id: last.id }, data: { state: "FAILED", error: `${last.error ?? ""} | verified: no label exists`.slice(0, 500) } });
  await prisma.package.update({ where: { id: packageId }, data: { labelState: "FAILED" } });
  await audit({ action: "label.verified_absent", entityType: "Package", entityId: packageId });
  return "NOT_FOUND";
}

export async function verifyLabelJob(packageId: string) {
  const r = await verifyLabel(packageId);
  if (r === "PENDING") throw new RetryableError("Label outcome still pending", MINUTE);
  if (r === "NOT_FOUND") await enqueue("label.purchase", { packageId }, { idempotencyKey: `label.purchase:${packageId}`, priority: 50 });
  return r;
}

/** Retrieves the printable shipping document from TikTok and stores it privately. */
export async function fetchLabelDocument(packageId: string) {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId } });
  if (pkg.labelState !== "PURCHASED" || !pkg.tiktokPackageId) throw new PermanentError("Package has no purchased label");
  if (pkg.labelStorageKey) {
    await enqueue("supplier.dispatch", { packageId }, { idempotencyKey: `supplier.dispatch:${packageId}` });
    return "ALREADY_STORED";
  }
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pkg.shopId } });
  const gw = actionGateway(shop, pkg.isSimulated);
  const doc = await gw.getShippingDocument(pkg.tiktokPackageId);
  const data = "data" in doc ? doc.data : await gw.downloadDocument(doc.url);
  if (data.subarray(0, 4).toString("latin1") !== "%PDF") throw new RetryableError("Shipping document is not a PDF yet");
  const key = `labels/${packageId}.pdf`;
  await (await storage()).put(key, data, "application/pdf");
  await prisma.package.update({ where: { id: packageId }, data: { labelStorageKey: key } });
  await enqueue("supplier.dispatch", { packageId }, { idempotencyKey: `supplier.dispatch:${packageId}` });
  return "STORED";
}
