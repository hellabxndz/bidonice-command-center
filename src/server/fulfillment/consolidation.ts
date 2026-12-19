import { prisma, type Tx } from "@/lib/db";
import { clock, HOUR, MINUTE } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { getSettings } from "../automation/settings";
import { authorizeExternalAction } from "../automation/guard";
import { actionGateway, gatewayForShop } from "../tiktok/gateway";
import { applyOrderSnapshot } from "../orders/ingest";
import { isFulfillmentEligible } from "../orders/status";
import { enqueue } from "../jobs/queue";
import { notify } from "../notifications/notify";

const OPEN_LIKE = ["OPEN"] as const;

/**
 * Ready-to-fulfill queue. Reserved lines are placed in an OPEN package per
 * (shop, buyer+address, warehouse). Packages stay open until the consolidation window ends —
 * after the LIVE session, or earlier if the dispatch deadline requires — so one buyer's
 * multiple purchases ship together. No label is bought and no shipping document is printed
 * while a package is OPEN (printing documents early stops TikTok's automatic consolidation).
 */
export async function assignLinesToPackages(tx: Tx, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { include: { reservation: true } }, liveSession: true } });
  const settings = await getSettings(tx);
  const pending = order.lines.filter((l) => l.status === "ACTIVE" && l.reservation?.status === "ACTIVE" && !l.packageId);
  const byWarehouse = new Map<string, typeof pending>();
  for (const l of pending) byWarehouse.set(l.reservation!.warehouseId, [...(byWarehouse.get(l.reservation!.warehouseId) ?? []), l]);

  for (const [warehouseId, lines] of byWarehouse) {
    const warehouse = await tx.warehouse.findUniqueOrThrow({ where: { id: warehouseId } });
    const finalizeAfter = computeFinalizeAfter(settings, order.shipByDeadline, order.liveSession);
    let pkg = settings.consolidationEnabled
      ? await tx.package.findFirst({ where: { buyerKey: order.buyerKey, warehouseId, shopId: order.shopId, status: { in: [...OPEN_LIKE] } } })
      : null;
    if (!pkg) {
      pkg = await tx.package.create({
        data: { buyerKey: order.buyerKey, shopId: order.shopId, warehouseId, supplierId: warehouse.supplierId, liveSessionId: order.liveSessionId, shipByDeadline: order.shipByDeadline, finalizeAfter, isSimulated: order.isSimulated },
      });
    } else {
      const earliestDeadline = minDate(pkg.shipByDeadline, order.shipByDeadline);
      await tx.package.update({ where: { id: pkg.id }, data: { shipByDeadline: earliestDeadline, finalizeAfter: minDate(pkg.finalizeAfter, finalizeAfter), version: { increment: 1 } } });
    }
    await tx.orderLine.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { packageId: pkg.id } });
  }
}

function minDate(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a < b ? a : b;
}

export function computeFinalizeAfter(
  s: { consolidationEnabled: boolean; finalizeAfterLiveMinutes: number; shipDeadlineSafetyHours: number },
  shipBy: Date | null,
  live: { status: string; endedAt: Date | null } | null,
): Date {
  const now = clock.ms();
  if (!s.consolidationEnabled) return new Date(now);
  const window = s.finalizeAfterLiveMinutes * MINUTE;
  const deadlineCap = shipBy ? shipBy.getTime() - s.shipDeadlineSafetyHours * HOUR : Infinity;
  let candidate: number;
  if (live && live.status === "LIVE" && !live.endedAt) candidate = deadlineCap === Infinity ? now + 12 * HOUR : deadlineCap; // re-set when the LIVE ends
  else if (live?.endedAt) candidate = live.endedAt.getTime() + window;
  else candidate = now + window;
  return new Date(Math.max(now, Math.min(candidate, deadlineCap)));
}

/** When a LIVE ends, its open packages finalize after the configured grace window. */
export async function onLiveSessionEnded(liveSessionId: string) {
  const s = await getSettings();
  const session = await prisma.liveSession.findUniqueOrThrow({ where: { id: liveSessionId } });
  const pkgs = await prisma.package.findMany({ where: { liveSessionId, status: "OPEN" } });
  for (const p of pkgs) {
    await prisma.package.update({ where: { id: p.id }, data: { finalizeAfter: computeFinalizeAfter(s, p.shipByDeadline, session) } });
  }
  return pkgs.length;
}

export type DetachOutcome = "DETACHED" | "PACKAGE_CANCELLED" | "LABEL_ALREADY_PURCHASED" | "NOT_IN_PACKAGE";

/** Removes a cancelled line from its package. Never silently drops a line from a labeled package. */
export async function detachLineFromPackage(tx: Tx, lineId: string): Promise<DetachOutcome> {
  const line = await tx.orderLine.findUniqueOrThrow({ where: { id: lineId }, include: { package: true } });
  const pkg = line.package;
  if (!pkg) return "NOT_IN_PACKAGE";
  if (pkg.labelState === "PURCHASED" || pkg.labelState === "IN_FLIGHT" || pkg.labelState === "NEEDS_VERIFICATION") {
    await tx.package.update({ where: { id: pkg.id }, data: { status: "EXCEPTION", exceptionReason: "Contains a cancelled line after label purchase — do not ship; follow TikTok void process" } });
    return "LABEL_ALREADY_PURCHASED";
  }
  await tx.orderLine.update({ where: { id: lineId }, data: { packageId: null } });
  const remaining = await tx.orderLine.count({ where: { packageId: pkg.id, status: "ACTIVE" } });
  if (remaining === 0) {
    await tx.package.update({ where: { id: pkg.id }, data: { status: "CANCELLED" } });
    await tx.fulfillmentAssignment.updateMany({ where: { packageId: pkg.id, status: { in: ["PENDING"] } }, data: { status: "CANCELLED" } });
    return "PACKAGE_CANCELLED";
  }
  return "DETACHED";
}

const TARE_GRAMS = 30;
export function packagingFor(itemCount: number, itemsWeight: number) {
  const dims = itemCount <= 3 ? { lengthCm: 23, widthCm: 15, heightCm: 3 } : { lengthCm: 30, widthCm: 23, heightCm: 5 };
  return { weightGrams: itemsWeight + TARE_GRAMS + (itemCount > 3 ? 40 : 0), ...dims };
}

/**
 * Locks package contents. Re-reads every order from TikTok first (the authoritative "refresh"),
 * so late cancellations and TikTok-side package changes are applied before anything is bought.
 */
export async function finalizePackage(packageId: string): Promise<"FINALIZED" | "CANCELLED" | "SPLIT" | "SKIPPED"> {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, include: { lines: { where: { status: "ACTIVE" }, include: { order: true } } } });
  if (!pkg || pkg.status !== "OPEN") return "SKIPPED";
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pkg.shopId } });

  // 1) Refresh orders from TikTok.
  const orderIds = [...new Set(pkg.lines.map((l) => l.order.tiktokOrderId))];
  if (orderIds.length) {
    const fresh = await gatewayForShop(shop).getOrders(orderIds);
    for (const o of fresh) await applyOrderSnapshot(shop, o);
    for (const o of fresh) {
      if (!isFulfillmentEligible(o)) {
        // e.g. went back ON_HOLD: keep the package open; it will be re-evaluated later.
        if (o.status !== "CANCELLED") {
          await prisma.package.update({ where: { id: packageId }, data: { finalizeAfter: new Date(clock.ms() + 15 * MINUTE) } });
          return "SKIPPED";
        }
      }
    }
  }
  const current = await prisma.package.findUniqueOrThrow({ where: { id: packageId }, include: { lines: { where: { status: "ACTIVE" }, include: { variant: true, order: true } } } });
  if (current.status !== "OPEN") return "SKIPPED";
  if (current.lines.length === 0) {
    await prisma.package.update({ where: { id: packageId }, data: { status: "CANCELLED" } });
    return "CANCELLED";
  }

  // 2) Respect TikTok's consolidation rules: lines in different TikTok packages can only ship
  //    together if TikTok lists them as combinable. Otherwise split.
  let ttPkgIds = [...new Set(current.lines.map((l) => l.tiktokPackageId).filter(Boolean))] as string[];
  let result: "FINALIZED" | "SPLIT" = "FINALIZED";
  // TikTok combines WHOLE packages. A TikTok package that also holds items routed to a different
  // BidOnIce package (another supplier/warehouse) must never be combined: that would drag those
  // items along and strand the other package on an emptied TikTok package. Ship such lines in their
  // own package, and still combine the rest.
  if (ttPkgIds.length > 1) {
    const sharedIds = [...new Set((await prisma.orderLine.findMany({ where: { tiktokPackageId: { in: ttPkgIds }, status: "ACTIVE", NOT: { packageId } }, select: { tiktokPackageId: true } })).map((l) => l.tiktokPackageId!))];
    if (sharedIds.length) {
      result = "SPLIT";
      // Keep one shared TikTok package here if every TikTok package is shared; move the rest out.
      const moveOut = sharedIds.length === ttPkgIds.length ? sharedIds.slice(1) : sharedIds;
      for (const sharedId of moveOut) {
        const lines = current.lines.filter((l) => l.tiktokPackageId === sharedId);
        const np = await prisma.package.create({
          data: { buyerKey: current.buyerKey, shopId: current.shopId, warehouseId: current.warehouseId, supplierId: current.supplierId, liveSessionId: current.liveSessionId, shipByDeadline: current.shipByDeadline, finalizeAfter: clock.now(), isSimulated: current.isSimulated },
        });
        await prisma.orderLine.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { packageId: np.id } });
        await finalizeContents(np.id, sharedId);
      }
      ttPkgIds = ttPkgIds.filter((id) => !moveOut.includes(id));
      await audit({ action: "package.split", entityType: "Package", entityId: packageId, metadata: { reason: "A TikTok package also holds items for another supplier's package", separated: moveOut } });
    }
  }
  let combinedTikTokPackageId = ttPkgIds[0] ?? null;
  if (ttPkgIds.length > 1) {
    const decision = await authorizeExternalAction({ kind: "TIKTOK_PACKAGE_COMBINE", entityType: "Package", entityId: packageId, summary: `Combine ${ttPkgIds.length} TikTok packages` });
    let group: { packageIds: string[] } | undefined;
    const gw = actionGateway(shop, decision.simulated);
    if (decision.simulated && !shop.isMock) {
      // DEMO mode on a real shop: TikTok is not called; same buyer/address/warehouse is treated as combinable.
      group = { packageIds: ttPkgIds };
    } else {
      group = (await gw.searchCombinablePackages()).find((g) => ttPkgIds.every((id) => g.packageIds.includes(id)));
    }
    if (group) {
      const keep = decision.simulated && !shop.isMock ? ttPkgIds[0] : (await gw.combinePackages(ttPkgIds)).packageId;
      combinedTikTokPackageId = keep;
      const remaining = await prisma.orderLine.findMany({ where: { packageId, status: "ACTIVE" }, select: { id: true } });
      await prisma.orderLine.updateMany({ where: { id: { in: remaining.map((l) => l.id) } }, data: { tiktokPackageId: keep } });
      await audit({ action: "package.combined", entityType: "Package", entityId: packageId, metadata: { tiktokPackages: ttPkgIds, kept: keep, simulated: decision.simulated } });
    } else {
      // Split by TikTok package: first group stays, others become their own packages.
      result = "SPLIT";
      const [first, ...others] = ttPkgIds;
      combinedTikTokPackageId = first;
      for (const other of others) {
        const lines = current.lines.filter((l) => l.tiktokPackageId === other);
        const np = await prisma.package.create({
          data: { buyerKey: current.buyerKey, shopId: current.shopId, warehouseId: current.warehouseId, supplierId: current.supplierId, liveSessionId: current.liveSessionId, shipByDeadline: current.shipByDeadline, finalizeAfter: clock.now(), isSimulated: current.isSimulated },
        });
        await prisma.orderLine.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { packageId: np.id } });
        await finalizeContents(np.id, other);
      }
      await audit({ action: "package.split", entityType: "Package", entityId: packageId, metadata: { reason: "TikTok does not list these packages as combinable", tiktokPackages: ttPkgIds } });
    }
  }
  await finalizeContents(packageId, combinedTikTokPackageId);
  return result;
}

async function finalizeContents(packageId: string, tiktokPackageId: string | null) {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId }, include: { lines: { where: { status: "ACTIVE" }, include: { variant: true } }, supplier: true } });
  const itemsWeight = pkg.lines.reduce((a, l) => a + (l.variant?.weightGrams ?? 50) * l.quantity, 0);
  const pk = packagingFor(pkg.lines.reduce((a, l) => a + l.quantity, 0), itemsWeight);
  const taken = tiktokPackageId ? await prisma.package.findFirst({ where: { tiktokPackageId, NOT: { id: packageId } } }) : null;
  const updated = await prisma.package.updateMany({
    where: { id: packageId, status: "OPEN" },
    data: { status: "FINALIZED", finalizedAt: clock.now(), tiktokPackageId: taken ? null : tiktokPackageId, ...pk, version: { increment: 1 } },
  });
  if (updated.count !== 1) return;
  await prisma.fulfillmentAssignment.upsert({
    where: { packageId },
    create: { packageId, supplierId: pkg.supplierId, method: pkg.supplier.integrationMethod, status: "PENDING", isSimulated: pkg.isSimulated },
    update: {},
  });
  await prisma.order.updateMany({ where: { lines: { some: { packageId } }, internalStatus: "READY_TO_FULFILL" }, data: { internalStatus: "IN_FULFILLMENT" } });
  await enqueue("label.purchase", { packageId }, { idempotencyKey: `label.purchase:${packageId}`, priority: 50 });
}

/**
 * Scheduled evaluator (every few minutes): finalizes packages whose window has closed and
 * flags late-shipment risk.
 */
export async function evaluateFulfillmentQueue() {
  const now = clock.now();
  const s = await getSettings();
  const due = await prisma.package.findMany({ where: { status: "OPEN", finalizeAfter: { lte: now } }, select: { id: true }, take: 200, orderBy: { shipByDeadline: "asc" } });
  let finalized = 0;
  for (const p of due) {
    const r = await finalizePackage(p.id);
    if (r === "FINALIZED" || r === "SPLIT") finalized++;
  }
  // Late-shipment risk: deadline within the safety window and no carrier scan yet.
  const atRisk = await prisma.package.findMany({
    where: { shipByDeadline: { lte: new Date(now.getTime() + s.shipDeadlineSafetyHours * HOUR) }, status: { in: ["OPEN", "FINALIZED", "LABEL_PENDING_APPROVAL", "LABEL_PURCHASED", "SUPPLIER_NOTIFIED", "SUPPLIER_ACKNOWLEDGED", "PACKING", "PACKED", "AWAITING_COLLECTION"] } },
    select: { id: true, shipByDeadline: true, status: true },
  });
  for (const p of atRisk) {
    const overdue = p.shipByDeadline! < now;
    if (overdue && p.status !== "OPEN") await prisma.package.update({ where: { id: p.id }, data: { status: "DELAYED", exceptionReason: `Dispatch deadline passed while ${p.status}` } });
    await notify({
      type: overdue ? "shipping.deadline_missed" : "shipping.deadline_risk",
      severity: overdue ? "CRITICAL" : "WARNING",
      title: overdue ? "Dispatch deadline missed" : "Late shipment risk",
      body: `Package ${p.id} must ship by ${p.shipByDeadline!.toISOString()} (status ${p.status}).`,
      entityType: "Package",
      entityId: p.id,
      dedupeKey: `${overdue ? "late" : "risk"}:${p.id}`,
    });
  }
  return { finalized, atRisk: atRisk.length };
}
