import { describe, expect, it } from "vitest";
import { allocatePackageCosts, computeOrderProfit, sumProfits, type ProfitInputOrder } from "@/server/finance/profit";

const rates = { referralBps: 600, transactionBps: 0 };
const line = (o: Partial<ProfitInputOrder["lines"][number]> = {}) => ({ id: "l", active: true, quantity: 1, originalPriceCents: 1200, sellerDiscountCents: 0, platformDiscountCents: 0, unitCostCents: 100, packagingCostCents: 10, packageId: "p1", ...o });
const order = (o: Partial<ProfitInputOrder> = {}): ProfitInputOrder => ({ id: "o1", cancelled: false, shippingFeeCents: 0, taxCents: 0, lines: [line()], settlements: [], refundsCents: 0, returnShippingCents: 0, ...o });

describe("profit calculations", () => {
  it("matches the $1 bracelet sold for $12 example exactly", () => {
    const alloc = allocatePackageCosts([{ id: "p1", labelCostCents: 450, labelChargedViaTikTok: true, supplierFulfillmentFeeCents: 150, supplierShippingFeeCents: 0, supplierPackagingFeeCents: 25, lineCountsByOrder: { o1: 1 } }]);
    const p = computeOrderProfit(order(), alloc, rates);
    // 1200 revenue - 100 cost - (10 + 25) packaging - 150 fulfillment - 450 label - 72 referral (6%)
    expect(p.estimatedProfit).toBe(1200 - 100 - 35 - 150 - 450 - 72);
    expect(p.estimatedProfit).toBe(393);
  });

  it("never counts sales tax as revenue", () => {
    const p = computeOrderProfit(order({ taxCents: 99 }), new Map(), rates);
    const q = computeOrderProfit(order({ taxCents: 0 }), new Map(), rates);
    expect(p.estimatedProfit).toBe(q.estimatedProfit);
    expect(p.taxExcluded).toBe(99);
  });

  it("deducts seller discounts but not TikTok-funded platform discounts", () => {
    const p = computeOrderProfit(order({ lines: [line({ sellerDiscountCents: 200, platformDiscountCents: 300 })] }), new Map(), rates);
    expect(p.netProductRevenue).toBe(1000);
    expect(p.platformDiscounts).toBe(300);
  });

  it("splits a combined package's costs across orders exactly", () => {
    const alloc = allocatePackageCosts([{ id: "p1", labelCostCents: 1001, labelChargedViaTikTok: true, supplierFulfillmentFeeCents: 100, supplierShippingFeeCents: 0, supplierPackagingFeeCents: 0, lineCountsByOrder: { a: 1, b: 2 } }]);
    expect(alloc.get("a")!.labelCost + alloc.get("b")!.labelCost).toBe(1001);
    expect(alloc.get("a")!.supplierFees + alloc.get("b")!.supplierFees).toBe(100);
  });

  it("realized profit uses settlement and does not double-count the TikTok label charge", () => {
    const alloc = allocatePackageCosts([{ id: "p1", labelCostCents: 450, labelChargedViaTikTok: true, supplierFulfillmentFeeCents: 150, supplierShippingFeeCents: 0, supplierPackagingFeeCents: 25, lineCountsByOrder: { o1: 1 } }]);
    // TikTok paid 1200 - 72 referral - 450 label = 678
    const p = computeOrderProfit(order({ settlements: [{ netSettlementCents: 678, refundCents: 0 }] }), alloc, rates);
    expect(p.realizedProfit).toBe(678 - 100 - 35 - 150);
    expect(p.realizedProfit).toBe(p.estimatedProfit);
  });

  it("subtracts a seller-paid label from realized profit when TikTok did not deduct it", () => {
    const alloc = allocatePackageCosts([{ id: "p1", labelCostCents: 450, labelChargedViaTikTok: false, supplierFulfillmentFeeCents: 0, supplierShippingFeeCents: 0, supplierPackagingFeeCents: 0, lineCountsByOrder: { o1: 1 } }]);
    const p = computeOrderProfit(order({ settlements: [{ netSettlementCents: 1128, refundCents: 0 }] }), alloc, rates);
    expect(p.realizedProfit).toBe(1128 - 100 - 10 - 450);
  });

  it("reports no realized profit for unsettled orders and zero revenue for cancelled ones", () => {
    expect(computeOrderProfit(order(), new Map(), rates).realizedProfit).toBeNull();
    const c = computeOrderProfit(order({ cancelled: true, shippingFeeCents: 500 }), new Map(), rates);
    expect(c.netProductRevenue).toBe(0);
    expect(c.customerShipping).toBe(0);
    expect(c.estimatedProfit).toBe(0);
  });

  it("sums totals with integer cents", () => {
    const rows = [computeOrderProfit(order({ id: "a" }), new Map(), rates), computeOrderProfit(order({ id: "b" }), new Map(), rates)];
    const t = sumProfits(rows);
    expect(t.netProductRevenue).toBe(2400);
    expect(t.orders).toBe(2);
    expect(Number.isInteger(t.estimatedProfit)).toBe(true);
  });
});
