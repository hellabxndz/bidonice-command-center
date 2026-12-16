import { allocate, applyBps, sumCents, type Cents } from "@/lib/money";

/**
 * Pure profit math (no I/O) so it can be unit-tested exhaustively.
 *
 * Definitions
 *  - Gross product sales: sum of original line prices (before discounts), active lines only.
 *  - Seller discounts reduce revenue. Platform discounts are funded by TikTok and do not.
 *  - Customer-paid shipping is revenue; the actual label charge is a cost.
 *  - Sales tax is collected/remitted by TikTok as marketplace facilitator: NEVER revenue.
 *  - Package-level costs (label, supplier fees) are split across the orders in a combined
 *    package with exact integer allocation.
 *  - Estimated profit uses configured fee rates. Realized profit uses TikTok settlement
 *    amounts and is only computed for settled orders.
 *  - A TikTok Shipping label is deducted in settlement, so it is not subtracted again from
 *    realized profit.
 */
export type ProfitInputOrder = {
  id: string;
  cancelled: boolean;
  shippingFeeCents: number;
  taxCents: number;
  lines: Array<{ id: string; active: boolean; quantity: number; originalPriceCents: number; sellerDiscountCents: number; platformDiscountCents: number; unitCostCents: number; packagingCostCents: number; packageId: string | null }>;
  settlements: Array<{ netSettlementCents: number; refundCents: number }>;
  refundsCents: number; // owner-confirmed refunds from after-sales cases not yet in settlement
  returnShippingCents: number;
};

export type ProfitInputPackage = {
  id: string;
  labelCostCents: number | null;
  labelChargedViaTikTok: boolean;
  supplierFulfillmentFeeCents: number;
  supplierShippingFeeCents: number;
  supplierPackagingFeeCents: number;
  /** order ids -> number of active lines of that order in this package (allocation weights) */
  lineCountsByOrder: Record<string, number>;
};

export type FeeRates = { referralBps: number; transactionBps: number };

export type OrderProfit = {
  orderId: string;
  grossProductSales: Cents;
  sellerDiscounts: Cents;
  platformDiscounts: Cents;
  netProductRevenue: Cents;
  customerShipping: Cents;
  taxExcluded: Cents;
  productCost: Cents;
  packagingCost: Cents;
  supplierFees: Cents;
  labelCost: Cents;
  labelCostInSettlement: Cents;
  estPlatformFees: Cents;
  refunds: Cents;
  returnShipping: Cents;
  estimatedProfit: Cents;
  settled: boolean;
  settlementNet: Cents;
  realizedProfit: Cents | null;
  units: number;
};

export function allocatePackageCosts(pkgs: ProfitInputPackage[]) {
  const out = new Map<string, { supplierFees: Cents; labelCost: Cents; labelInSettlement: Cents; packaging: Cents }>();
  const add = (orderId: string, k: "supplierFees" | "labelCost" | "labelInSettlement" | "packaging", v: Cents) => {
    const cur = out.get(orderId) ?? { supplierFees: 0, labelCost: 0, labelInSettlement: 0, packaging: 0 };
    cur[k] += v;
    out.set(orderId, cur);
  };
  for (const p of pkgs) {
    const orderIds = Object.keys(p.lineCountsByOrder).sort();
    if (orderIds.length === 0) continue;
    const weights = orderIds.map((o) => p.lineCountsByOrder[o]);
    const fees = allocate(p.supplierFulfillmentFeeCents + p.supplierShippingFeeCents, weights);
    const pack = allocate(p.supplierPackagingFeeCents, weights);
    const label = allocate(p.labelCostCents ?? 0, weights);
    orderIds.forEach((o, i) => {
      add(o, "supplierFees", fees[i]);
      add(o, "packaging", pack[i]);
      add(o, "labelCost", label[i]);
      if (p.labelChargedViaTikTok) add(o, "labelInSettlement", label[i]);
    });
  }
  return out;
}

export function computeOrderProfit(o: ProfitInputOrder, pkgAlloc: ReturnType<typeof allocatePackageCosts>, rates: FeeRates): OrderProfit {
  const active = o.cancelled ? [] : o.lines.filter((l) => l.active);
  const gross = sumCents(active.map((l) => l.originalPriceCents * l.quantity));
  const sellerDisc = sumCents(active.map((l) => l.sellerDiscountCents * l.quantity));
  const platformDisc = sumCents(active.map((l) => l.platformDiscountCents * l.quantity));
  const netProduct = gross - sellerDisc;
  const shipping = o.cancelled ? 0 : o.shippingFeeCents;
  const productCost = sumCents(active.map((l) => l.unitCostCents * l.quantity));
  const alloc = pkgAlloc.get(o.id) ?? { supplierFees: 0, labelCost: 0, labelInSettlement: 0, packaging: 0 };
  const packaging = sumCents(active.map((l) => l.packagingCostCents * l.quantity)) + alloc.packaging;
  const feeBase = netProduct + shipping;
  const estFees = o.cancelled ? 0 : applyBps(feeBase, rates.referralBps) + applyBps(feeBase, rates.transactionBps);
  const refunds = o.refundsCents;
  const estimated = netProduct + shipping - productCost - packaging - alloc.supplierFees - alloc.labelCost - estFees - refunds - o.returnShippingCents;
  const settled = o.settlements.length > 0;
  const settlementNet = sumCents(o.settlements.map((s) => s.netSettlementCents));
  const refundsInSettlement = sumCents(o.settlements.map((s) => Math.abs(s.refundCents)));
  const refundsOutside = Math.max(0, refunds - refundsInSettlement);
  const realized = settled
    ? settlementNet - productCost - packaging - alloc.supplierFees - (alloc.labelCost - alloc.labelInSettlement) - refundsOutside - o.returnShippingCents
    : null;
  return {
    orderId: o.id,
    grossProductSales: gross,
    sellerDiscounts: sellerDisc,
    platformDiscounts: platformDisc,
    netProductRevenue: netProduct,
    customerShipping: shipping,
    taxExcluded: o.taxCents,
    productCost,
    packagingCost: packaging,
    supplierFees: alloc.supplierFees,
    labelCost: alloc.labelCost,
    labelCostInSettlement: alloc.labelInSettlement,
    estPlatformFees: estFees,
    refunds,
    returnShipping: o.returnShippingCents,
    estimatedProfit: estimated,
    settled,
    settlementNet,
    realizedProfit: realized,
    units: active.reduce((a, l) => a + l.quantity, 0),
  };
}

export type ProfitTotals = Omit<OrderProfit, "orderId" | "settled" | "realizedProfit"> & { orders: number; settledOrders: number; realizedProfit: Cents; cancelledOrders: number };

export function sumProfits(rows: OrderProfit[], cancelledOrders = 0): ProfitTotals {
  const keys: Array<keyof OrderProfit> = ["grossProductSales", "sellerDiscounts", "platformDiscounts", "netProductRevenue", "customerShipping", "taxExcluded", "productCost", "packagingCost", "supplierFees", "labelCost", "labelCostInSettlement", "estPlatformFees", "refunds", "returnShipping", "estimatedProfit", "settlementNet", "units"];
  const t = Object.fromEntries(keys.map((k) => [k, sumCents(rows.map((r) => r[k] as number))])) as unknown as ProfitTotals;
  t.orders = rows.length;
  t.settledOrders = rows.filter((r) => r.settled).length;
  t.realizedProfit = sumCents(rows.map((r) => r.realizedProfit ?? 0));
  t.cancelledOrders = cancelledOrders;
  return t;
}
