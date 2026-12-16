import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { parseMoneyToCents } from "@/lib/money";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import { gatewayForShop } from "../tiktok/gateway";
import { syncOrder } from "../orders/ingest";
import { notify } from "../notifications/notify";
import { inspectReturn, recordReturnArrival } from "../inventory/reservations";
import type { TtsAfterSale } from "../tiktok/types";

/**
 * After-sales follow TikTok's official process. BidOnIce mirrors cancellations, returns and
 * refunds from TikTok, alerts the owner and records decisions. It never issues a refund or
 * approves a costly replacement on its own: the owner decides, and the decision is executed
 * in TikTok Seller Center (or via the return/refund APIs once verified and approved).
 */
export async function syncAfterSales(shopDbId: string, lookbackSeconds = 2 * 86400) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const items = await gatewayForShop(shop).searchAfterSales({ updateTimeGe: Math.floor(clock.ms() / 1000) - lookbackSeconds });
  let upserted = 0;
  for (const a of items) {
    await upsertCase(shop.id, a);
    upserted++;
  }
  return { upserted };
}

function mapType(a: TtsAfterSale) {
  if (a.kind === "CANCELLATION") return "CANCELLATION";
  if (a.type === "REFUND_ONLY") return "REFUND_ONLY";
  if (a.type === "REPLACEMENT") return "REPLACEMENT";
  return "RETURN_AND_REFUND";
}

async function upsertCase(shopDbId: string, a: TtsAfterSale) {
  let order = await prisma.order.findUnique({ where: { tiktokOrderId: a.order_id } });
  if (!order) {
    await syncOrder(shopDbId, a.order_id).catch(() => undefined);
    order = await prisma.order.findUnique({ where: { tiktokOrderId: a.order_id } });
    if (!order) return;
  }
  const type = mapType(a);
  const pendingDecision = /PENDING|REQUEST/i.test(a.status) && type !== "CANCELLATION";
  const resolved = /COMPLETE|SUCCESS|CLOSED|REFUNDED/i.test(a.status);
  const status = resolved ? "RESOLVED" : pendingDecision ? "AWAITING_OWNER" : /REJECT/i.test(a.status) ? "REJECTED" : "AWAITING_TIKTOK";
  const existing = await prisma.afterSaleCase.findUnique({ where: { externalId: a.id } });
  const data = {
    orderId: order.id,
    type,
    tiktokStatus: a.status,
    status: existing?.status === "INSPECTING" && !resolved ? "INSPECTING" : status,
    reason: a.reason?.slice(0, 500) ?? null,
    refundAmountCents: parseMoneyToCents(a.refund_amount),
    returnShippingCostCents: parseMoneyToCents(a.return_shipping_fee),
    requiresOwnerDecision: pendingDecision,
  };
  const c = existing ? await prisma.afterSaleCase.update({ where: { id: existing.id }, data }) : await prisma.afterSaleCase.create({ data: { ...data, externalId: a.id, createdAt: clock.now() } });
  if (!existing) {
    const label = type === "CANCELLATION" ? "Cancellation" : type === "REPLACEMENT" ? "Replacement request" : "Refund/return request";
    await notify({ type: type === "CANCELLATION" ? "aftersales.cancellation" : "aftersales.refund_request", severity: pendingDecision ? "WARNING" : "INFO", title: `${label} on order ${a.order_id}`, body: `${a.reason ?? "No reason given"}. Amount: $${(data.refundAmountCents / 100).toFixed(2)}.${pendingDecision ? " Owner decision required — respond in TikTok Seller Center before the deadline." : ""}`, entityType: "AfterSaleCase", entityId: c.id, dedupeKey: `aftersale:${a.id}`, audience: ["OWNER", "MANAGER"] });
  }
  if (type === "CANCELLATION") await syncOrder(shopDbId, a.order_id).catch(() => undefined);
}

/** Owner records a decision. The refund itself is executed in TikTok's after-sales flow. */
export async function decideCase(caseId: string, userId: string, role: string, decision: "APPROVE" | "REJECT", note?: string) {
  if (role !== "OWNER") throw new ForbiddenError("Only the owner can decide refunds and replacements");
  const c = await prisma.afterSaleCase.findUniqueOrThrow({ where: { id: caseId } });
  if (!c.requiresOwnerDecision) throw new PermanentError("This case does not need a decision");
  await prisma.afterSaleCase.update({ where: { id: caseId }, data: { requiresOwnerDecision: false, decidedById: userId, decidedAt: clock.now(), status: decision === "APPROVE" ? (c.type === "RETURN_AND_REFUND" ? "AWAITING_RETURN" : "AWAITING_TIKTOK") : "REJECTED" } });
  await audit({ actorUserId: userId, action: `aftersales.${decision.toLowerCase()}`, entityType: "AfterSaleCase", entityId: caseId, metadata: { note, amountCents: c.refundAmountCents } });
}

/** Returned parcel received at a warehouse and inspected. */
export async function receiveAndInspectReturn(caseId: string, userId: string, results: Array<{ orderLineId: string; result: "RESTOCK" | "DAMAGED" }>) {
  const c = await prisma.afterSaleCase.findUniqueOrThrow({ where: { id: caseId } });
  await prisma.$transaction(async (tx) => {
    for (const r of results) {
      const line = await tx.orderLine.findUniqueOrThrow({ where: { id: r.orderLineId }, include: { reservation: true } });
      if (line.orderId !== c.orderId || !line.variantId || !line.reservation) throw new PermanentError("Line does not belong to this case");
      await recordReturnArrival(tx, line.variantId, line.reservation.warehouseId, line.quantity, caseId);
      await inspectReturn(tx, line.variantId, line.reservation.warehouseId, line.quantity, r.result, caseId, userId);
      await tx.orderLine.update({ where: { id: line.id }, data: { status: "RETURNED" } });
    }
    await tx.afterSaleCase.update({ where: { id: caseId }, data: { status: "RESOLVED", inspectionResult: results.every((r) => r.result === "RESTOCK") ? "RESTOCK" : "DAMAGED" } });
  });
  await audit({ actorUserId: userId, action: "aftersales.return_inspected", entityType: "AfterSaleCase", entityId: caseId, metadata: { results } });
}

export async function staleCaseAlerts() {
  const stale = await prisma.afterSaleCase.count({ where: { requiresOwnerDecision: true, createdAt: { lt: new Date(clock.ms() - DAY) } } });
  if (stale) await notify({ type: "aftersales.overdue", severity: "CRITICAL", title: "After-sales decisions overdue", body: `${stale} refund/return request(s) have waited over 24h. TikTok may auto-approve requests that are not answered in time.`, audience: ["OWNER"], dedupeKey: `aftersale-overdue:${clock.now().toISOString().slice(0, 13)}` });
}
