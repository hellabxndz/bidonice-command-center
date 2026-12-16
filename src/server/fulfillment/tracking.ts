import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { actionGateway } from "../tiktok/gateway";
import { consumeReservation } from "../inventory/reservations";
import { notify } from "../notifications/notify";
import { enqueue } from "../jobs/queue";
import type { TtsTrackingEvent } from "../tiktok/types";

export type NormalizedStatus = "LABEL_CREATED" | "PICKED_UP" | "IN_TRANSIT" | "OUT_FOR_DELIVERY" | "DELIVERED" | "EXCEPTION" | "RETURNED";

/** Carrier events are free text in many APIs; map them conservatively. */
export function normalizeTrackingEvent(e: TtsTrackingEvent): NormalizedStatus {
  const s = (e.status ?? "").toUpperCase();
  if (["LABEL_CREATED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"].includes(s)) return s as NormalizedStatus;
  const d = e.description.toLowerCase();
  if (/return(ed)? to sender|returning to sender/.test(d)) return "RETURNED";
  if (/delivered/.test(d) && !/not delivered|undeliverable/.test(d)) return "DELIVERED";
  if (/out for delivery/.test(d)) return "OUT_FOR_DELIVERY";
  if (/exception|undeliverable|damaged|delay|lost|unable/.test(d)) return "EXCEPTION";
  if (/picked up|accepted|acceptance|received by carrier|origin scan|shipment received/.test(d)) return "PICKED_UP";
  if (/label|shipping information|pre-shipment|awaiting item/.test(d)) return "LABEL_CREATED";
  return "IN_TRANSIT";
}

const CARRIER_MOVEMENT: NormalizedStatus[] = ["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];
const TRACKABLE = ["LABEL_PURCHASED", "SUPPLIER_NOTIFIED", "SUPPLIER_ACKNOWLEDGED", "PACKING", "PACKED", "AWAITING_COLLECTION", "IN_TRANSIT", "DELAYED", "EXCEPTION"] as const;

export async function syncPackageTracking(packageId: string) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, include: { lines: { include: { order: true } } } });
  if (!pkg || pkg.labelState !== "PURCHASED" || !(TRACKABLE as readonly string[]).includes(pkg.status)) return { changed: false };
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pkg.shopId } });
  const gw = actionGateway(shop, pkg.isSimulated);
  const orderIds = [...new Set(pkg.lines.map((l) => l.order.tiktokOrderId))];
  const events = (await gw.getTracking(orderIds[0])).filter((e) => e.occurred_at > 0);
  if (events.length) {
    await prisma.trackingEvent.createMany({
      data: events.map((e) => ({ packageId, occurredAt: new Date(e.occurred_at * 1000), status: normalizeTrackingEvent(e), description: e.description.slice(0, 300), location: e.location?.slice(0, 100), source: pkg.isSimulated ? "SIMULATED" : "TIKTOK" })),
      skipDuplicates: true,
    });
  }
  return applyTrackingState(packageId);
}

/** Derives package/order state from stored tracking events. Idempotent. */
export async function applyTrackingState(packageId: string) {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId }, include: { trackingEvents: { orderBy: { occurredAt: "asc" } }, lines: true } });
  const statuses = pkg.trackingEvents.map((e) => e.status as NormalizedStatus);
  const last = pkg.trackingEvents.at(-1);
  const firstMovement = pkg.trackingEvents.find((e) => CARRIER_MOVEMENT.includes(e.status as NormalizedStatus));
  let next = pkg.status;
  if (statuses.includes("RETURNED")) next = "RETURNED";
  else if (statuses.includes("DELIVERED")) next = "DELIVERED";
  else if (firstMovement) next = last?.status === "EXCEPTION" ? "DELAYED" : "IN_TRANSIT";
  else if (last?.status === "EXCEPTION") next = "DELAYED";

  // Stalled shipments.
  if (next === "IN_TRANSIT" && last && clock.ms() - last.occurredAt.getTime() > 4 * DAY) next = "DELAYED";
  const stalledDays = last ? (clock.ms() - last.occurredAt.getTime()) / DAY : 0;
  if ((next === "DELAYED" || next === "IN_TRANSIT") && firstMovement && stalledDays > 10) next = "LOST";

  if (next === pkg.status && !(firstMovement && !pkg.inTransitAt)) return { changed: false, status: next };

  await prisma.$transaction(async (tx) => {
    const data: Record<string, unknown> = { status: next, lastTrackingAt: last?.occurredAt ?? null };
    if (firstMovement && !pkg.inTransitAt) {
      data.inTransitAt = firstMovement.occurredAt;
      // Real carrier scan: the units leave BidOnIce-owned stock now (not at label time).
      for (const line of pkg.lines.filter((l) => l.status === "ACTIVE")) await consumeReservation(tx, line.id);
      await tx.fulfillmentAssignment.updateMany({ where: { packageId, status: { in: ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"] } }, data: { status: "HANDED_OFF", handedOffAt: firstMovement.occurredAt } });
    }
    if (next === "DELIVERED" && !pkg.deliveredAt) data.deliveredAt = pkg.trackingEvents.find((e) => e.status === "DELIVERED")!.occurredAt;
    await tx.package.update({ where: { id: packageId }, data });
    const orderIds = [...new Set(pkg.lines.map((l) => l.orderId))];
    if (next === "IN_TRANSIT") await tx.order.updateMany({ where: { id: { in: orderIds }, internalStatus: { in: ["IN_FULFILLMENT", "READY_TO_FULFILL"] } }, data: { internalStatus: "SHIPPED" } });
    if (next === "DELIVERED") {
      // An order is delivered once all of its packages are delivered.
      for (const oid of orderIds) {
        const open = await tx.orderLine.count({ where: { orderId: oid, status: "ACTIVE", OR: [{ packageId: null }, { package: { status: { not: "DELIVERED" } } }] } });
        if (open === 0) await tx.order.updateMany({ where: { id: oid, internalStatus: { in: ["SHIPPED", "IN_FULFILLMENT"] } }, data: { internalStatus: "DELIVERED", deliveredAt: data.deliveredAt as Date } });
      }
    }
    await audit({ action: "package.tracking_status", entityType: "Package", entityId: packageId, metadata: { from: pkg.status, to: next } }, tx);
  });

  if (next === "DELIVERED") await notify({ type: "shipping.delivered", severity: "INFO", title: "Package delivered", body: `Package ${packageId} (${pkg.trackingNumber}) delivered.`, entityType: "Package", entityId: packageId, dedupeKey: `delivered:${packageId}` });
  if (next === "DELAYED") await notify({ type: "shipping.delayed", severity: "WARNING", title: "Shipment delayed", body: `Package ${packageId} (${pkg.trackingNumber}): ${last?.description ?? "no carrier movement"}`, entityType: "Package", entityId: packageId, dedupeKey: `delayed:${packageId}` });
  if (next === "LOST") {
    await notify({ type: "shipping.lost", severity: "CRITICAL", title: "Package may be lost", body: `Package ${packageId} (${pkg.trackingNumber}) has had no carrier movement for over 10 days. Open a claim through TikTok's after-sales process.`, entityType: "Package", entityId: packageId, dedupeKey: `lost:${packageId}` });
    const orderId = pkg.lines[0]?.orderId;
    if (orderId) await prisma.afterSaleCase.create({ data: { orderId, type: "LOST_PACKAGE", status: "AWAITING_OWNER", requiresOwnerDecision: true, reason: `No carrier movement since ${last?.occurredAt.toISOString()}` } });
  }
  if (next === "RETURNED") await notify({ type: "shipping.returned", severity: "WARNING", title: "Package returned to sender", body: `Package ${packageId} (${pkg.trackingNumber}) is being returned.`, entityType: "Package", entityId: packageId, dedupeKey: `returned:${packageId}` });
  return { changed: true, status: next };
}

/** Scheduled sweep: queue tracking refresh for every package that can still move. */
export async function trackingSweep() {
  const pkgs = await prisma.package.findMany({ where: { labelState: "PURCHASED", status: { in: [...TRACKABLE] } }, select: { id: true } });
  for (const p of pkgs) await enqueue("tracking.sync", { packageId: p.id }, { idempotencyKey: `tracking.sync:${p.id}`, priority: 150 });
  return pkgs.length;
}
