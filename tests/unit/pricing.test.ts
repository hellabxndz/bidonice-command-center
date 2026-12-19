import { describe, expect, it } from "vitest";
import { minProfitablePrice, profitAt } from "@/server/finance/pricing";

describe("minimum profitable price", () => {
  it("handles the tennis-chain example: $0.71 product, $3.50 fulfillment", () => {
    // 6% TikTok fees, $3.00 required profit, no margin rule.
    const r = minProfitablePrice({ productCostCents: 71, fulfillmentCents: 350, feeBps: 600, minProfitCents: 300 });
    expect(r.costsCents).toBe(421);
    expect(r.priceCents).toBe(767); // (4.21 + 3.00) / 0.94 = $7.67: fee $0.46 → profit exactly $3.00
    expect(r.profitCents).toBeGreaterThanOrEqual(300);
    expect(profitAt(r.priceCents - 1, { productCostCents: 71, fulfillmentCents: 350, feeBps: 600, minProfitCents: 300 }).profitCents).toBeLessThan(300);
  });

  it("uses whichever of profit and margin requires the higher price", () => {
    const base = { productCostCents: 200, supplierShippingCents: 150, packagingCents: 25, labelCents: 450, feeBps: 600, minProfitCents: 100 };
    const byProfit = minProfitablePrice(base);
    const byMargin = minProfitablePrice({ ...base, minMarginBps: 3000 });
    expect(byProfit.binding).toBe("profit");
    expect(byMargin.binding).toBe("margin");
    expect(byMargin.priceCents).toBeGreaterThan(byProfit.priceCents);
    expect(byMargin.marginBps).toBeGreaterThanOrEqual(3000);
    expect(byMargin.priceCents - 1).toBeGreaterThan(0);
    const below = profitAt(byMargin.priceCents - 1, { ...base, minMarginBps: 3000 });
    expect(below.profitCents * 10000 < 3000 * (byMargin.priceCents - 1)).toBe(true);
  });

  it("is exact in integer cents across many inputs", () => {
    for (let cost = 0; cost <= 3000; cost += 137) {
      for (const bps of [0, 600, 800, 1250]) {
        const i = { productCostCents: cost, fulfillmentCents: 350, labelCents: 410, feeBps: bps, fixedFeeCents: 30, minProfitCents: 275, minMarginBps: 2000 };
        const r = minProfitablePrice(i);
        expect(Number.isInteger(r.priceCents)).toBe(true);
        expect(r.profitCents).toBeGreaterThanOrEqual(275);
        expect(r.profitCents * 10000).toBeGreaterThanOrEqual(2000 * r.priceCents);
        const less = profitAt(r.priceCents - 1, i);
        expect(less.profitCents < 275 || less.profitCents * 10000 < 2000 * (r.priceCents - 1)).toBe(true);
      }
    }
  });

  it("rejects impossible settings", () => {
    expect(() => minProfitablePrice({ productCostCents: 100, feeBps: 6000, minProfitCents: 0, minMarginBps: 5000 })).toThrow(/under 100%/);
    expect(() => minProfitablePrice({ productCostCents: -1, feeBps: 600, minProfitCents: 0 })).toThrow(/zero or more/);
  });
});
