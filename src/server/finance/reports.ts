import { prisma } from "@/lib/db";
import { sumCents, type Cents } from "@/lib/money";
import { getSettings } from "../automation/settings";
import { allocatePackageCosts, computeOrderProfit, sumProfits, type OrderProfit, type ProfitInputOrder, type ProfitInputPackage } from "./profit";

export type DataScope = "real" | "simulated" | "all";

export function simulatedFilter(scope: DataScope) {
  return scope === "all" ? {} : { isSimulated: scope === "simulated" };
}

/** Loads orders in a window and computes per-order profit with exact package-cost allocation. */
export async function orderProfits(from: Date, to: Date, scope: DataScope) {
  const settings = await getSettings();
  const orders = await prisma.order.findMany({
    where: { createdAt: { gte: from, lt: to }, ...simulatedFilter(scope), internalStatus: { notIn: ["AWAITING_PAYMENT"] } },
    include: {
      lines: { include: { variant: { select: { packagingCostCents: true, sku: true, title: true, productId: true } } } },
      settlements: true,
      afterSaleCases: true,
      liveSession: { select: { id: true, title: true, hostUserId: true } },
    },
  });
  const pkgIds = [...new Set(orders.flatMap((o) => o.lines.map((l) => l.packageId).filter(Boolean)))] as string[];
  const pkgs = pkgIds.length
    ? await prisma.package.findMany({ where: { id: { in: pkgIds } }, include: { supplier: true, lines: { select: { orderId: true, status: true } } } })
    : [];
  const pkgInputs: ProfitInputPackage[] = pkgs.map((p) => {
    const counts: Record<string, number> = {};
    for (const l of p.lines) if (l.status === "ACTIVE" || p.labelState === "PURCHASED") counts[l.orderId] = (counts[l.orderId] ?? 0) + 1;
    const shipped = p.labelState === "PURCHASED";
    return {
      id: p.id,
      labelCostCents: shipped ? p.labelCostCents : null,
      labelChargedViaTikTok: p.labelChargedViaTikTok,
      // Supplier fees are only incurred once the supplier packs (label purchased and not cancelled).
      supplierFulfillmentFeeCents: shipped && p.status !== "CANCELLED" ? p.supplier.fulfillmentFeeCents : 0,
      supplierShippingFeeCents: shipped && p.status !== "CANCELLED" ? p.supplier.shippingFeeCents : 0,
      supplierPackagingFeeCents: shipped && p.status !== "CANCELLED" ? p.supplier.packagingFeeCents : 0,
      lineCountsByOrder: counts,
    };
  });
  const alloc = allocatePackageCosts(pkgInputs);
  const rates = { referralBps: settings.estReferralFeeBps, transactionBps: settings.estTransactionFeeBps };
  const rows = orders.map((o) => {
    const input: ProfitInputOrder = {
      id: o.id,
      cancelled: o.internalStatus === "CANCELLED",
      shippingFeeCents: o.shippingFeeCents,
      taxCents: o.taxCents,
      lines: o.lines.map((l) => ({ id: l.id, active: l.status === "ACTIVE", quantity: l.quantity, originalPriceCents: l.originalPriceCents, sellerDiscountCents: l.sellerDiscountCents, platformDiscountCents: l.platformDiscountCents, unitCostCents: l.unitCostCents, packagingCostCents: l.variant?.packagingCostCents ?? 0, packageId: l.packageId })),
      settlements: o.settlements.map((s) => ({ netSettlementCents: s.netSettlementCents, refundCents: s.refundCents })),
      refundsCents: sumCents(o.afterSaleCases.filter((c) => c.status === "RESOLVED" && c.type !== "CANCELLATION").map((c) => c.refundAmountCents)),
      returnShippingCents: sumCents(o.afterSaleCases.map((c) => c.returnShippingCostCents)),
    };
    return { order: o, profit: computeOrderProfit(input, alloc, rates) };
  });
  return { rows, pkgs, settings };
}

export type Breakdown = { key: string; label: string; units: number; revenue: Cents; estimatedProfit: Cents; realizedProfit: Cents; orders: number };

function addTo(map: Map<string, Breakdown>, key: string, label: string, p: OrderProfit, unitsOverride?: number, revenueOverride?: number, profitShare = 1) {
  const b = map.get(key) ?? { key, label, units: 0, revenue: 0, estimatedProfit: 0, realizedProfit: 0, orders: 0 };
  b.units += unitsOverride ?? p.units;
  b.revenue += revenueOverride ?? p.netProductRevenue + p.customerShipping;
  b.estimatedProfit += Math.round(p.estimatedProfit * profitShare);
  b.realizedProfit += Math.round((p.realizedProfit ?? 0) * profitShare);
  b.orders += 1;
  map.set(key, b);
}

export async function financialReport(from: Date, to: Date, scope: DataScope) {
  const { rows, pkgs } = await orderProfits(from, to, scope);
  // Orders that may never ship (oversold / on hold) are reported separately as "at risk".
  const AT_RISK = ["NEEDS_ATTENTION", "ON_HOLD"];
  const live = rows.filter((r) => r.order.internalStatus !== "CANCELLED" && !AT_RISK.includes(r.order.internalStatus));
  const atRiskRows = rows.filter((r) => AT_RISK.includes(r.order.internalStatus));
  const totals = sumProfits(live.map((r) => r.profit), rows.filter((r) => r.order.internalStatus === "CANCELLED").length);
  const atRisk = { orders: atRiskRows.length, revenueCents: sumCents(atRiskRows.map((r) => r.profit.netProductRevenue + r.profit.customerShipping)) };

  // Cancelled-after-label orders still carry label cost.
  const cancelledCosts = sumCents(rows.filter((r) => r.order.internalStatus === "CANCELLED").map((r) => r.profit.labelCost));

  const byProduct = new Map<string, Breakdown>();
  const bySupplier = new Map<string, Breakdown>();
  const bySession = new Map<string, Breakdown>();
  const byHost = new Map<string, Breakdown>();
  const byDay = new Map<string, Breakdown>();
  const pkgSupplier = new Map(pkgs.map((p) => [p.id, p.supplier.name]));
  for (const { order, profit } of live) {
    const revenue = profit.netProductRevenue + profit.customerShipping;
    const activeLines = order.lines.filter((l) => l.status === "ACTIVE");
    for (const l of activeLines) {
      const share = revenue > 0 ? (l.originalPriceCents - l.sellerDiscountCents) / Math.max(1, profit.netProductRevenue) : 1 / activeLines.length;
      addTo(byProduct, l.variant?.sku ?? l.sku ?? "unmapped", l.variant?.title ?? l.productName, profit, l.quantity, l.originalPriceCents - l.sellerDiscountCents, share);
      const sup = l.packageId ? pkgSupplier.get(l.packageId) ?? "Unassigned" : "Unassigned";
      addTo(bySupplier, sup, sup, profit, l.quantity, l.originalPriceCents - l.sellerDiscountCents, share);
    }
    if (order.liveSession) {
      addTo(bySession, order.liveSession.id, order.liveSession.title, profit);
      if (order.liveSession.hostUserId) addTo(byHost, order.liveSession.hostUserId, order.liveSession.hostUserId, profit);
    }
    const day = order.createdAt.toISOString().slice(0, 10);
    addTo(byDay, day, day, profit);
  }
  const hosts = await prisma.user.findMany({ where: { id: { in: [...byHost.keys()] } }, select: { id: true, name: true } });
  for (const h of hosts) byHost.get(h.id)!.label = h.name;

  const [expenses, labor, inventoryValue, pendingPayouts] = await Promise.all([
    prisma.expense.groupBy({ by: ["category"], where: { incurredOn: { gte: from, lt: to } }, _sum: { amountCents: true } }),
    laborCost(from, to),
    inventoryValuation(),
    pendingPayoutEstimate(scope),
  ]);
  const expenseTotal = sumCents(expenses.map((e) => e._sum.amountCents ?? 0)) + labor;
  return {
    totals,
    atRisk,
    cancelledLabelCosts: cancelledCosts,
    expenses: [...expenses.map((e) => ({ category: e.category, cents: e._sum.amountCents ?? 0 })), { category: "LABOR (time entries)", cents: labor }],
    expenseTotal,
    netEstimatedProfit: totals.estimatedProfit - cancelledCosts - expenseTotal,
    netRealizedProfit: totals.realizedProfit - expenseTotal,
    inventoryValue,
    pendingPayouts,
    byProduct: [...byProduct.values()].sort((a, b) => b.revenue - a.revenue),
    bySupplier: [...bySupplier.values()].sort((a, b) => b.revenue - a.revenue),
    bySession: [...bySession.values()],
    byHost: [...byHost.values()],
    byDay: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

export async function laborCost(from: Date, to: Date): Promise<Cents> {
  const entries = await prisma.timeEntry.findMany({ where: { clockIn: { gte: from, lt: to }, clockOut: { not: null } } });
  return sumCents(entries.map((e) => Math.round(((e.clockOut!.getTime() - e.clockIn.getTime()) / 3_600_000) * e.hourlyRateCents)));
}

/** Owned inventory value at landed cost (wholesale + import). Supplier catalog stock is excluded. */
export async function inventoryValuation() {
  const balances = await prisma.inventoryBalance.findMany({ where: { variant: { fulfillmentType: "OWNED" } }, include: { variant: { select: { wholesaleCostCents: true, importCostCents: true } } } });
  let available = 0;
  let reserved = 0;
  let inTransit = 0;
  for (const b of balances) {
    const unit = b.variant.wholesaleCostCents + b.variant.importCostCents;
    available += (b.onHand - b.reserved) * unit;
    reserved += b.reserved * unit;
    inTransit += b.inTransit * unit;
  }
  return { availableCents: available, reservedCents: reserved, inTransitCents: inTransit };
}

/** Orders that shipped but have not settled: money expected from TikTok, not yet cash. */
export async function pendingPayoutEstimate(scope: DataScope) {
  const settings = await getSettings();
  const orders = await prisma.order.findMany({
    where: { internalStatus: { in: ["SHIPPED", "DELIVERED", "COMPLETED"] }, settlements: { none: {} }, ...simulatedFilter(scope) },
    select: { originalProductCents: true, sellerDiscountCents: true, shippingFeeCents: true },
  });
  const gross = sumCents(orders.map((o) => o.originalProductCents - o.sellerDiscountCents + o.shippingFeeCents));
  const fees = Math.round((gross * (settings.estReferralFeeBps + settings.estTransactionFeeBps)) / 10000);
  const statements = await prisma.financeStatement.aggregate({ where: { paymentStatus: { in: ["PROCESSING"] }, ...(scope === "all" ? {} : { isSimulated: scope === "simulated" }) }, _sum: { settlementCents: true } });
  return { unsettledOrders: orders.length, estimatedCents: gross - fees, statementsProcessingCents: statements._sum.settlementCents ?? 0 };
}

export function periodRange(period: "day" | "week" | "month" | "year", anchor: Date) {
  const a = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate()));
  let from = a;
  let to: Date;
  if (period === "day") to = new Date(a.getTime() + 86400000);
  else if (period === "week") {
    const dow = (a.getUTCDay() + 6) % 7;
    from = new Date(a.getTime() - dow * 86400000);
    to = new Date(from.getTime() + 7 * 86400000);
  } else if (period === "month") {
    from = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1));
    to = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 1));
  } else {
    from = new Date(Date.UTC(a.getUTCFullYear(), 0, 1));
    to = new Date(Date.UTC(a.getUTCFullYear() + 1, 0, 1));
  }
  return { from, to };
}
