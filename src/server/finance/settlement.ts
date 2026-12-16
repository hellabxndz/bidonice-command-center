import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { parseMoneyToCents } from "@/lib/money";
import { gatewayForShop } from "../tiktok/gateway";
import { notify } from "../notifications/notify";

/** Pulls TikTok statements and per-order settlement transactions (authoritative realized amounts). */
export async function syncSettlements(shopDbId: string, lookbackDays = 14) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const gw = gatewayForShop(shop);
  const nowS = Math.floor(clock.ms() / 1000);
  const statements = await gw.getStatements({ statementTimeGe: nowS - lookbackDays * 86400, statementTimeLt: nowS + 1 });
  for (const s of statements) {
    const data = {
      statementTime: new Date(s.statement_time * 1000),
      currency: s.currency ?? "USD",
      revenueCents: parseMoneyToCents(s.revenue_amount),
      feeCents: parseMoneyToCents(s.fee_amount),
      adjustmentCents: parseMoneyToCents(s.adjustment_amount),
      shippingCostCents: parseMoneyToCents(s.shipping_cost_amount),
      settlementCents: parseMoneyToCents(s.settlement_amount),
      paymentStatus: s.payment_status ?? null,
      paymentId: s.payment_id ?? null,
      isSimulated: shop.isMock,
    };
    await prisma.financeStatement.upsert({ where: { tiktokStatementId: s.id }, create: { tiktokStatementId: s.id, ...data }, update: data });
  }
  // Orders that have shipped/delivered and have no settlement yet.
  const candidates = await prisma.order.findMany({
    where: { shopId: shop.id, internalStatus: { in: ["SHIPPED", "DELIVERED", "COMPLETED", "CANCELLED"] }, settlements: { none: {} }, updatedAt: { gte: new Date(clock.ms() - 60 * DAY) } },
    select: { id: true, tiktokOrderId: true },
    take: 200,
  });
  let settled = 0;
  for (const o of candidates) {
    const txns = await gw.getOrderStatementTransactions(o.tiktokOrderId);
    for (const t of txns) {
      const abs = (v?: string) => Math.abs(parseMoneyToCents(v));
      await prisma.orderSettlement.upsert({
        where: { orderId_externalTxnId: { orderId: o.id, externalTxnId: t.id } },
        create: {
          orderId: o.id,
          externalTxnId: t.id,
          statementId: t.statement_id,
          revenueCents: parseMoneyToCents(t.revenue_amount),
          referralFeeCents: abs(t.referral_fee_amount),
          transactionFeeCents: abs(t.transaction_fee_amount),
          otherFeeCents: abs(t.other_fee_amount),
          shippingCostCents: abs(t.shipping_cost_amount),
          refundCents: abs(t.refund_amount),
          adjustmentCents: parseMoneyToCents(t.adjustment_amount),
          netSettlementCents: parseMoneyToCents(t.settlement_amount),
          settledAt: new Date(t.settled_time * 1000),
          isSimulated: shop.isMock,
        },
        update: {},
      });
      settled++;
    }
  }
  // Delivered more than 21 days ago and still unsettled -> unreconciled payment alert.
  const stale = await prisma.order.count({ where: { shopId: shop.id, internalStatus: { in: ["DELIVERED", "COMPLETED"] }, deliveredAt: { lt: new Date(clock.ms() - 21 * DAY) }, settlements: { none: {} } } });
  if (stale > 0) {
    await notify({ type: "finance.unreconciled", severity: "WARNING", title: "Unreconciled payments", body: `${stale} delivered order(s) have no TikTok settlement after 21 days. Review in Finances.`, dedupeKey: `unreconciled:${shop.id}:${clock.now().toISOString().slice(0, 10)}`, audience: ["OWNER"] });
  }
  return { statements: statements.length, transactions: settled };
}
