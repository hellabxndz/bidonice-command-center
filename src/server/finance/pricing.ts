import type { Cents } from "@/lib/money";

/**
 * Minimum profitable price ("starting bid") calculator. All amounts are integer cents.
 *
 *   costs  C = product + supplier shipping + fulfillment + packaging + label + other + fixed platform fee
 *   fees     = price × fee rate (TikTok referral + transaction, in basis points; tax is not revenue)
 *   profit   = price − fees − C
 *
 * The minimum price satisfies BOTH requirements:  profit ≥ minProfit  and  profit / price ≥ minMargin.
 *   from profit:  P ≥ (C + minProfit) / (1 − f)
 *   from margin:  P ≥ C / (1 − f − m)
 * The result is the lowest whole-cent price that passes both, checked with the profit engine's fee rounding.
 */
export type PriceInputs = {
  productCostCents: Cents;
  supplierShippingCents?: Cents;
  fulfillmentCents?: Cents;
  packagingCents?: Cents;
  labelCents?: Cents;
  otherCents?: Cents;
  feeBps: number; // e.g. 600 = 6% of the selling price
  fixedFeeCents?: Cents;
  minProfitCents: Cents;
  minMarginBps?: number; // e.g. 2500 = 25% of the selling price
};

export type PriceResult = {
  priceCents: Cents;
  costsCents: Cents;
  feesCents: Cents;
  profitCents: Cents;
  marginBps: number;
  binding: "profit" | "margin";
};

const fee = (price: number, bps: number) => Math.round((price * bps) / 10000); // same half-up rule as applyBps

export function totalCosts(i: PriceInputs): Cents {
  return i.productCostCents + (i.supplierShippingCents ?? 0) + (i.fulfillmentCents ?? 0) + (i.packagingCents ?? 0) + (i.labelCents ?? 0) + (i.otherCents ?? 0) + (i.fixedFeeCents ?? 0);
}

export function profitAt(priceCents: Cents, i: PriceInputs) {
  const costsCents = totalCosts(i);
  const feesCents = fee(priceCents, i.feeBps);
  const profitCents = priceCents - feesCents - costsCents;
  return { costsCents, feesCents, profitCents, marginBps: priceCents > 0 ? Math.floor((profitCents * 10000) / priceCents) : 0 };
}

export function minProfitablePrice(i: PriceInputs): PriceResult {
  for (const [k, v] of Object.entries(i)) if (typeof v === "number" && (!Number.isFinite(v) || v < 0)) throw new Error(`${k} must be zero or more`);
  const f = i.feeBps / 10000;
  const m = (i.minMarginBps ?? 0) / 10000;
  if (f >= 1 || f + m >= 1) throw new Error("Fees plus required margin must be under 100% of the price");
  const C = totalCosts(i);
  const byProfit = Math.ceil((C + i.minProfitCents) / (1 - f));
  const byMargin = m > 0 ? Math.ceil(C / (1 - f - m)) : 0;
  let price = Math.max(byProfit, byMargin, 1);
  const ok = (p: number) => {
    const r = profitAt(p, i);
    return r.profitCents >= i.minProfitCents && r.profitCents * 10000 >= (i.minMarginBps ?? 0) * p;
  };
  // Fee rounding can make the closed-form answer a cent off either way: settle on the true minimum.
  for (let guard = 0; !ok(price) && guard < 1000; guard++) price++;
  for (let guard = 0; price > 1 && ok(price - 1) && guard < 1000; guard++) price--;
  const r = profitAt(price, i);
  return { priceCents: price, ...r, binding: byMargin > byProfit ? "margin" : "profit" };
}
