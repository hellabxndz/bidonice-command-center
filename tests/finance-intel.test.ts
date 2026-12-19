import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, HOUR, MINUTE } from "@/lib/clock";
import { enqueue } from "@/server/jobs/queue";
import { setDropship, updateSupplierStock, upsertOffer } from "@/server/inventory/dropship";
import { compareSources, profitabilityAlerts, skuPricing, supplierMetrics } from "@/server/finance/profitability";
import { cashPosition } from "@/server/finance/cash";
import { applySupplierAction } from "@/server/suppliers/dispatch";
import { drain, nextOrderId, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

let f: Fixture;
beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
  await prisma.automationSettings.update({ where: { id: "singleton" }, data: { minProfitPerOrderCents: 300, estLabelCostCents: 450, estReferralFeeBps: 600, estTransactionFeeBps: 0, lowMarginThresholdBps: 0, estFixedFeePerOrderCents: 0 } });
});

describe("minimum profitable price per SKU", () => {
  it("flags SKUs whose starting bid no longer covers costs, and re-checks after a supplier price rise", async () => {
    // Supplier A fees: fulfillment 1.50 + packaging 0.25; variant packaging 0.10; label 4.50.
    const v = f.variants[0]; // landed 1.20, min sell 8.00
    let p = (await skuPricing([v.id])).get(v.id)!;
    // costs = 120 + 150 + (25 + 10) + 450 = 755; (755 + 300) / 0.94 = 1122.3; at $11.22 the fee is $0.67 → profit exactly $3.00
    expect(p.min.costsCents).toBe(755);
    expect(p.min.priceCents).toBe(1122);
    expect(p.startingBidOk).toBe(false); // starting bid $8.00 is below $11.22
    expect(await profitabilityAlerts([v.id])).toBe(1);
    expect(await prisma.notification.count({ where: { type: "pricing.below_minimum" } })).toBe(1);
    await prisma.productVariant.update({ where: { id: v.id }, data: { minSellPriceCents: 1200, listPriceCents: 1500 } });
    p = (await skuPricing([v.id])).get(v.id)!;
    expect(p.startingBidOk && p.listOk).toBe(true);
    expect(p.profitAtMinSell).toBeGreaterThanOrEqual(300);
  });

  it("compares supplier sources side by side so a cheaper supplier is easy to spot", async () => {
    await prisma.warehouse.update({ where: { id: f.whB.id }, data: { isApprovedShipFrom: true } });
    const sku = await prisma.productVariant.create({ data: { productId: f.chain.id, sku: "CMP-1", title: "chain", wholesaleCostCents: 0, listPriceCents: 2000 } });
    const a = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "A1", name: "chain", wholesaleCostCents: 600 } });
    const b = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supB.id, supplierSku: "B1", name: "chain", wholesaleCostCents: 71 } });
    await setDropship(f.owner.id, { variantId: sku.id, catalogItemId: a.id, warehouseId: f.whA.id });
    await upsertOffer(f.owner.id, { variantId: sku.id, catalogItemId: b.id, warehouseId: f.whB.id });
    await updateSupplierStock({ catalogItemId: b.id, quantity: 40, via: "STAFF" });
    const rows = await compareSources(sku.id);
    const ra = rows.find((r) => r.supplierSku === "A1")!;
    const rb = rows.find((r) => r.supplierSku === "B1")!;
    expect(ra.status).toBe("ACTIVE");
    expect(rb.status).toBe("STANDBY");
    expect(rb.minPriceCents).toBeLessThan(ra.minPriceCents);
    expect(rb.profitAtListCents).toBeGreaterThan(ra.profitAtListCents);
    expect(rb.stock).toBe(40);
    expect(rb.liveEligible).toBe(false); // supplier B is not onboarded
  });
});

describe("cash position", () => {
  it("tracks what is owed to a dropship supplier from hand-off, and payments recorded against it", async () => {
    const item = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "EV-1", name: "ring", wholesaleCostCents: 900 } });
    const v = await prisma.productVariant.create({ data: { productId: f.product.id, sku: "DS-1", tiktokSkuId: "TTS-DS", title: "ring", wholesaleCostCents: 0, listPriceCents: 3500 } });
    await setDropship(f.owner.id, { variantId: v.id, catalogItemId: item.id, warehouseId: f.whA.id });
    await updateSupplierStock({ catalogItemId: item.id, quantity: 5, via: "STAFF" });
    const id = nextOrderId();
    await placeOrder(f, { orderId: id, items: [{ lineItemId: `${id}-1`, skuId: "TTS-DS", sellerSku: "DS-1", productName: "ring", priceCents: 3500 }] });
    await drain();
    let cash = await cashPosition("simulated");
    expect(cash.supplierUpcomingCents).toBe(900); // reserved, not yet shipped
    expect(cash.supplierOutstandingCents).toBe(0);
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    const actor = { supplierId: f.supA.id, via: "PORTAL" as const };
    for (const step of ["ACKNOWLEDGE", "PACKED", "HANDED_OFF"] as const) await applySupplierAction(a.id, actor, step);
    cash = await cashPosition("simulated");
    // goods 9.00 + supplier fees (1.50 fulfillment + 0.00 shipping + 0.25 packaging)
    expect(cash.suppliers.find((s) => s.supplierId === f.supA.id)!.outstandingCents).toBe(1075);
    await prisma.supplierPayment.create({ data: { supplierId: f.supA.id, amountCents: 1075, paidAt: clock.now() } });
    cash = await cashPosition("simulated");
    expect(cash.supplierOutstandingCents).toBe(0);
  });
});

describe("supplier reliability", () => {
  it("scores suppliers only from real fulfillment history", async () => {
    expect((await supplierMetrics()).get(f.supA.id)!.score).toBeNull(); // no history yet
    for (let i = 0; i < 6; i++) {
      const pkg = await prisma.package.create({ data: { buyerKey: `b${i}`, shopId: f.shop.id, warehouseId: f.whA.id, supplierId: f.supA.id, status: "IN_TRANSIT", shipByDeadline: new Date(clock.ms() + 48 * HOUR), inTransitAt: new Date(clock.ms() + (i === 0 ? 72 : 24) * HOUR) } });
      await prisma.fulfillmentAssignment.create({ data: { packageId: pkg.id, supplierId: f.supA.id, method: "PORTAL", status: i === 5 ? "REJECTED" : "HANDED_OFF", sentAt: clock.now(), acknowledgedAt: new Date(clock.ms() + (i < 4 ? 1 : 10) * HOUR), isSimulated: false } });
    }
    const m = (await supplierMetrics()).get(f.supA.id)!;
    expect(m.assignments).toBe(6);
    expect(m.ackOnTimePct).toBe(67); // 4 of 6 within the 4h acknowledgement window
    expect(m.shippedOnTimePct).toBe(83); // 5 of 6 before the ship-by deadline
    expect(m.rejectionPct).toBe(17);
    expect(m.score).toBeGreaterThan(50);
    expect(m.score).toBeLessThan(100);
  });
});
