import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, DAY, MINUTE } from "@/lib/clock";
import { encrypt } from "@/lib/crypto";
import { ForbiddenError } from "@/lib/errors";
import { enqueue } from "@/server/jobs/queue";
import { setDropship, setOwned, staleDropshipStockAlerts, updateSupplierStock } from "@/server/inventory/dropship";
import { createPurchaseOrder, restockRecommendations } from "@/server/inventory/purchasing";
import { inventoryValuation } from "@/server/finance/reports";
import { signSupplierBody } from "@/server/suppliers/adapter";
import { ingestSupplierWebhook } from "@/server/suppliers/inbound";
import { sandboxCarrierScan } from "@/server/tiktok/sandbox";
import { drain, nextOrderId, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

let f: Fixture;
let ds: { variantId: string; itemId: string };

beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
  const item = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "EV-RING-7", name: "Iced ring size 7", wholesaleCostCents: 900 } });
  const v = await prisma.productVariant.create({ data: { productId: f.product.id, sku: "DS-RING-7", tiktokSkuId: "TTS-DS-1", title: "Iced Ring 7", wholesaleCostCents: 0, listPriceCents: 3500, minSellPriceCents: 2500, weightGrams: 15 } });
  await setDropship(f.owner.id, { variantId: v.id, catalogItemId: item.id, warehouseId: f.whA.id });
  ds = { variantId: v.id, itemId: item.id };
});

function order(buyer?: string) {
  const id = nextOrderId();
  return placeOrder(f, { orderId: id, buyer, items: [{ lineItemId: `${id}-1`, skuId: "TTS-DS-1", sellerSku: "DS-RING-7", productName: "Iced Ring 7", priceCents: 3500 }] });
}
const balance = () => prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId: ds.variantId, warehouseId: f.whA.id } } });

describe("dropship mode", () => {
  it("links the SKU to the supplier item, takes the supplier's cost, and sells nothing while stock is unknown", async () => {
    const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: ds.variantId } });
    expect(v.fulfillmentType).toBe("DROPSHIP");
    expect(v.wholesaleCostCents).toBe(900);
    expect(v.defaultSupplierId).toBe(f.supA.id);
    await order();
    await drain();
    const o = await prisma.order.findFirstOrThrow();
    expect(o.internalStatus).toBe("NEEDS_ATTENTION");
    expect(o.needsAttentionReason).toMatch(/dropship: not enough supplier stock/);
  });

  it("never sells more than the supplier reports", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 3, via: "STAFF" });
    for (let i = 0; i < 5; i++) await order(`buyer-${i}`);
    await drain();
    const statuses = (await prisma.order.findMany()).map((o) => o.internalStatus).sort();
    expect(statuses.filter((s) => s === "READY_TO_FULFILL")).toHaveLength(3);
    expect(statuses.filter((s) => s === "NEEDS_ATTENTION")).toHaveLength(2);
    const b = await balance();
    expect(b.onHand).toBe(3);
    expect(b.reserved).toBe(3);
    // Orders cost the supplier's wholesale price.
    const line = await prisma.orderLine.findFirstOrThrow({ where: { reservation: { isNot: null } } });
    expect(line.unitCostCents).toBe(900);
  });

  it("never takes away units already committed when the supplier count drops, and alerts", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 2, via: "STAFF" });
    await order("a");
    await order("b");
    await drain();
    const r = await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 1, via: "STAFF" });
    expect(r.shortfalls).toBe(1);
    const b = await balance();
    expect(b.reserved).toBe(2);
    expect(b.onHand).toBe(2); // clamped to committed units
    expect(await prisma.notification.count({ where: { type: "dropship.stock_short", severity: "CRITICAL" } })).toBe(1);
  });

  it("fulfils from the supplier's warehouse and ships only on a carrier scan", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 5, via: "STAFF" });
    await order();
    await drain();
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const pkg = await prisma.package.findFirstOrThrow({ include: { assignment: true } });
    expect(pkg.warehouseId).toBe(f.whA.id);
    expect(pkg.supplierId).toBe(f.supA.id);
    expect(pkg.assignment?.status).toBe("SENT");
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("IN_FULFILLMENT");
    await sandboxCarrierScan(pkg.tiktokPackageId!, "PICKED_UP");
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    const b = await balance();
    expect(b.sold).toBe(1);
    expect(b.onHand).toBe(4);
    // The supplier's next count is authoritative again.
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 10, via: "STAFF" });
    expect((await balance()).onHand).toBe(10);
  });

  it("keeps supplier stock out of owned inventory: valuation, purchase orders and restock", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 100, via: "STAFF" });
    const before = await inventoryValuation();
    await prisma.inventoryBalance.updateMany({ where: { variantId: { not: ds.variantId } }, data: { onHand: 0 } });
    const after = await inventoryValuation();
    expect(before.availableCents).toBeGreaterThan(0);
    expect(after.availableCents).toBe(0); // the 100 supplier units are worth $0 to BidOnIce
    await expect(createPurchaseOrder(f.owner.id, { supplierId: f.supA.id, warehouseId: f.whA.id, lines: [{ variantId: ds.variantId, quantity: 5, unitCostCents: 900 }] })).rejects.toThrow(/dropship/);
    expect((await restockRecommendations()).some((r) => r.variantId === ds.variantId)).toBe(false);
  });

  it("allows one dropship SKU per supplier item, and refuses SKUs that still hold owned stock", async () => {
    const other = await prisma.productVariant.create({ data: { productId: f.product.id, sku: "DS-RING-7-B", title: "dup", wholesaleCostCents: 0 } });
    await expect(setDropship(f.owner.id, { variantId: other.id, catalogItemId: ds.itemId, warehouseId: f.whA.id })).rejects.toThrow(/already selling/);
    expect(await prisma.supplierOffer.count({ where: { variantId: other.id } })).toBe(0);
    const item2 = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "EV-2", name: "x", wholesaleCostCents: 100 } });
    await expect(setDropship(f.owner.id, { variantId: f.variants[0].id, catalogItemId: item2.id, warehouseId: f.whA.id })).rejects.toThrow(/owned stock/);
    await expect(setDropship(f.owner.id, { variantId: other.id, catalogItemId: item2.id, warehouseId: f.whB.id })).rejects.toThrow(/same supplier/);
  });

  it("switching back to owned drops the supplier's quantity", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 7, via: "STAFF" });
    await setOwned(f.owner.id, ds.variantId);
    expect((await balance()).onHand).toBe(0);
    expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: ds.variantId } })).fulfillmentType).toBe("OWNED");
  });

  it("suppliers can update only their own stock (portal scoping and signed webhook)", async () => {
    await expect(updateSupplierStock({ catalogItemId: ds.itemId, supplierId: f.supB.id, quantity: 999, via: "PORTAL" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await balance()).onHand).toBe(0);

    const SECRET = "supplier-a-secret-0123456789abcdef";
    await prisma.supplier.update({ where: { id: f.supA.id }, data: { webhookSecretEnc: encrypt(SECRET) } });
    const raw = JSON.stringify({ eventId: "stock-1", action: "STOCK_UPDATE", stock: [{ supplierSku: "EV-RING-7", quantity: 12 }, { supplierSku: "NOPE", quantity: 3 }] });
    const ts = String(Math.floor(clock.ms() / 1000));
    const r = await ingestSupplierWebhook("supplier-a", raw, ts, signSupplierBody(SECRET, ts, raw));
    expect(r.status).toBe(200);
    expect(r.body.unknownSkus).toEqual(["NOPE"]);
    expect((await balance()).onHand).toBe(12);
    // Supplier B's webhook cannot touch supplier A's SKU (looked up within B's own catalog).
    await prisma.supplier.update({ where: { id: f.supB.id }, data: { webhookSecretEnc: encrypt("b-secret-b-secret-b-secret-1234") } });
    const rawB = JSON.stringify({ eventId: "stock-b", action: "STOCK_UPDATE", stock: [{ supplierSku: "EV-RING-7", quantity: 0 }] });
    const rb = await ingestSupplierWebhook("supplier-b", rawB, ts, signSupplierBody("b-secret-b-secret-b-secret-1234", ts, rawB));
    expect(rb.body.unknownSkus).toEqual(["EV-RING-7"]);
    expect((await balance()).onHand).toBe(12);
  });

  it("warns when a dropship item's stock count is more than a day old", async () => {
    await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 4, via: "STAFF" });
    expect(await staleDropshipStockAlerts()).toBe(0);
    clock.advance(DAY + MINUTE);
    expect(await staleDropshipStockAlerts()).toBe(1);
    expect(await prisma.notification.count({ where: { type: "dropship.stock_stale" } })).toBe(1);
  });
});

it("blocks stale supplier stock at routing time even before the stale-stock sweep", async () => {
  await updateSupplierStock({ catalogItemId: ds.itemId, quantity: 5, via: "STAFF" });
  clock.advance(DAY + MINUTE);
  const o = await order();
  await drain();
  expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } })).internalStatus).toBe("NEEDS_ATTENTION");
  expect((await balance()).reserved).toBe(0);
});
