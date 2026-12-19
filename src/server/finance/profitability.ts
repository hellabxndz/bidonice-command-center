import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { getSettings, type Settings } from "../automation/settings";
import { notify } from "../notifications/notify";
import { stockFreshness } from "../inventory/dropship";
import { domesticSourceReady } from "../inventory/routing-policy";
import { minProfitablePrice, profitAt, type PriceInputs, type PriceResult } from "./pricing";

type SupplierFees = { fulfillmentFeeCents: number; shippingFeeCents: number; packagingFeeCents: number };

/** Cost inputs for selling one unit of a SKU from a given source (owned stock or a supplier offer). */
export function priceInputsFor(settings: Settings, unitCostCents: number, supplier: SupplierFees | null, variantPackagingCents: number): PriceInputs {
  return {
    productCostCents: unitCostCents,
    supplierShippingCents: supplier?.shippingFeeCents ?? 0,
    fulfillmentCents: supplier?.fulfillmentFeeCents ?? 0,
    packagingCents: (supplier?.packagingFeeCents ?? 0) + variantPackagingCents,
    labelCents: settings.estLabelCostCents,
    fixedFeeCents: settings.estFixedFeePerOrderCents,
    feeBps: settings.estReferralFeeBps + settings.estTransactionFeeBps,
    minProfitCents: settings.minProfitPerOrderCents,
    minMarginBps: settings.lowMarginThresholdBps,
  };
}

export type SkuPricing = { inputs: PriceInputs; min: PriceResult; startingBidOk: boolean; listOk: boolean; profitAtList: number; profitAtMinSell: number };

/** Minimum profitable price for a SKU from its primary source, and whether its configured prices meet it. */
export async function skuPricing(variantIds?: string[]) {
  const settings = await getSettings();
  const variants = await prisma.productVariant.findMany({
    where: { active: true, ...(variantIds ? { id: { in: variantIds } } : {}) },
    include: { defaultSupplier: true, offers: { where: { status: "ACTIVE" }, orderBy: [{ priority: "asc" }, { createdAt: "asc" }], take: 1, include: { catalogItem: { include: { supplier: true } } } } },
  });
  const out = new Map<string, SkuPricing>();
  for (const v of variants) {
    const offer = v.fulfillmentType === "DROPSHIP" ? v.offers[0] : undefined;
    const unitCost = offer ? offer.catalogItem.wholesaleCostCents : v.wholesaleCostCents + v.importCostCents;
    const inputs = priceInputsFor(settings, unitCost, offer ? offer.catalogItem.supplier : v.defaultSupplier, v.packagingCostCents);
    const min = minProfitablePrice(inputs);
    out.set(v.id, {
      inputs,
      min,
      startingBidOk: v.minSellPriceCents >= min.priceCents,
      listOk: v.listPriceCents >= min.priceCents,
      profitAtList: profitAt(v.listPriceCents, inputs).profitCents,
      profitAtMinSell: profitAt(v.minSellPriceCents, inputs).profitCents,
    });
  }
  return out;
}

/** Side-by-side comparison of every supplier source for a SKU: cost, minimum price, stock, eligibility. */
export async function compareSources(variantId: string, preloadedMetrics?: Map<string, SupplierMetric>) {
  const settings = await getSettings();
  const v = await prisma.productVariant.findUniqueOrThrow({
    where: { id: variantId },
    include: { offers: { include: { warehouse: true, catalogItem: { include: { supplier: true } } }, orderBy: [{ status: "asc" }, { priority: "asc" }] } },
  });
  const metrics = preloadedMetrics ?? (await supplierMetrics());
  return v.offers.map((o) => {
    const inputs = priceInputsFor(settings, o.catalogItem.wholesaleCostCents, o.catalogItem.supplier, v.packagingCostCents);
    const min = minProfitablePrice(inputs);
    const s = o.catalogItem.supplier;
    return {
      offerId: o.id,
      status: o.status,
      priority: o.priority,
      supplierId: s.id,
      supplierName: s.name,
      supplierSku: o.catalogItem.supplierSku,
      warehouse: `${o.warehouse.city}, ${o.warehouse.state} ${o.warehouse.country}`,
      unitCostCents: o.catalogItem.wholesaleCostCents,
      perOrderFeesCents: s.fulfillmentFeeCents + s.shippingFeeCents + s.packagingFeeCents,
      landedCostCents: min.costsCents,
      minPriceCents: min.priceCents,
      profitAtListCents: profitAt(v.listPriceCents, inputs).profitCents,
      stock: o.catalogItem.supplierReportedStock,
      freshness: stockFreshness(o.catalogItem.stockUpdatedAt, settings.dropshipMaxStockAgeHours),
      liveEligible: domesticSourceReady({ ...o.warehouse, supplier: s }),
      reliability: metrics.get(s.id)?.score ?? null,
    };
  });
}

/** Daily (and after supplier cost changes): alert on SKUs whose starting bid no longer meets minimum profit. */
export async function profitabilityAlerts(variantIds?: string[]) {
  const pricing = await skuPricing(variantIds);
  const failing = [...pricing.entries()].filter(([, p]) => !p.startingBidOk || !p.listOk);
  if (failing.length === 0) return 0;
  const variants = await prisma.productVariant.findMany({ where: { id: { in: failing.map(([id]) => id) } }, select: { id: true, sku: true } });
  const list = variants.slice(0, 10).map((v) => `${v.sku} (min $${(pricing.get(v.id)!.min.priceCents / 100).toFixed(2)})`).join(", ");
  await notify({
    type: "pricing.below_minimum",
    severity: "WARNING",
    title: `${failing.length} SKU(s) priced below minimum profit`,
    body: `Starting bid or list price no longer covers costs, fees and your required profit: ${list}${variants.length > 10 ? ", …" : ""}. Raise the price, switch to a cheaper supplier source, or stop selling.`,
    dedupeKey: `pricing-below:${clock.now().toISOString().slice(0, 10)}:${failing.length}`,
    audience: ["OWNER", "MANAGER"],
  });
  return failing.length;
}

// ───────────── supplier reliability ─────────────

export type SupplierMetric = {
  assignments: number;
  ackOnTimePct: number | null;
  avgAckHours: number | null;
  shippedOnTimePct: number | null;
  rejectionPct: number | null;
  issuePct: number | null;
  problemPackages: number;
  syncOk: boolean | null;
  score: number | null; // 0–100; null until there is enough history
};

/** Reliability over the last N days, from real fulfillment history (never invented). */
export async function supplierMetrics(days = 90): Promise<Map<string, SupplierMetric>> {
  const settings = await getSettings();
  const since = new Date(clock.ms() - days * 86_400_000);
  const suppliers = await prisma.supplier.findMany({ select: { id: true, lastStockSyncOk: true, stockFeedType: true } });
  const assignments = await prisma.fulfillmentAssignment.findMany({
    where: { createdAt: { gte: since }, isSimulated: false, status: { not: "PENDING" } },
    select: { supplierId: true, status: true, sentAt: true, acknowledgedAt: true, _count: { select: { issues: true } }, package: { select: { status: true, inTransitAt: true, shipByDeadline: true } } },
  });
  const out = new Map<string, SupplierMetric>();
  for (const s of suppliers) {
    const mine = assignments.filter((a) => a.supplierId === s.id);
    const n = mine.length;
    const acked = mine.filter((a) => a.sentAt && a.acknowledgedAt);
    const ackHours = acked.map((a) => (a.acknowledgedAt!.getTime() - a.sentAt!.getTime()) / 3_600_000);
    const ackOnTime = acked.filter((_, i) => ackHours[i] * 60 <= settings.supplierAckTimeoutMinutes).length;
    const shipped = mine.filter((a) => a.package.inTransitAt && a.package.shipByDeadline);
    const shippedOnTime = shipped.filter((a) => a.package.inTransitAt! <= a.package.shipByDeadline!).length;
    const rejected = mine.filter((a) => a.status === "REJECTED").length;
    const withIssues = mine.filter((a) => a._count.issues > 0).length;
    const problems = mine.filter((a) => ["EXCEPTION", "LOST", "DELAYED"].includes(a.package.status)).length;
    const pct = (x: number, d: number) => (d ? Math.round((x / d) * 100) : null);
    const m: SupplierMetric = {
      assignments: n,
      ackOnTimePct: pct(ackOnTime, acked.length),
      avgAckHours: ackHours.length ? Math.round((ackHours.reduce((a, b) => a + b, 0) / ackHours.length) * 10) / 10 : null,
      shippedOnTimePct: pct(shippedOnTime, shipped.length),
      rejectionPct: pct(rejected, n),
      issuePct: pct(withIssues, n),
      problemPackages: problems,
      syncOk: s.stockFeedType ? s.lastStockSyncOk : null,
      score: null,
    };
    if (n >= 5) {
      // Weighted: shipping on time matters most, then acknowledgement, then clean (no issue / no reject) orders.
      const parts: Array<[number | null, number]> = [[m.shippedOnTimePct, 0.4], [m.ackOnTimePct, 0.25], [m.issuePct === null ? null : 100 - m.issuePct, 0.2], [m.rejectionPct === null ? null : 100 - m.rejectionPct, 0.15]];
      const used = parts.filter(([v]) => v !== null) as Array<[number, number]>;
      const w = used.reduce((a, [, x]) => a + x, 0);
      m.score = w ? Math.round(used.reduce((a, [v, x]) => a + v * x, 0) / w) : null;
    }
    out.set(s.id, m);
  }
  return out;
}
