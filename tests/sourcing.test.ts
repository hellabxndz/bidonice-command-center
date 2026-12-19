import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { enqueue } from "@/server/jobs/queue";
import { setOfferStatus, switchToOffer, updateSupplierStock, upsertOffer } from "@/server/inventory/dropship";
import { applyOrderSnapshot } from "@/server/orders/ingest";
import { buildPayload } from "@/server/suppliers/dispatch";
import { finalizePackage } from "@/server/fulfillment/consolidation";
import type { TtsOrder } from "@/server/tiktok/types";
import { drain, nextOrderId, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

/**
 * Supplier independence: a SKU can have several supplier sources; switching is a data change;
 * in-flight orders keep their source; orders are never silently moved to another supplier.
 */
let f: Fixture;
let sku: { id: string };
let offerA: { id: string };
let offerB: { id: string };
let itemA: string;
let itemB: string;

async function fulfil() {
  clock.advance(31 * MINUTE);
  await enqueue("fulfillment.evaluate", {});
  await drain({ maxAdvanceMs: 10 * MINUTE });
}

function lineFor(orderId: string, n = 1) {
  return { lineItemId: `${orderId}-${n}`, skuId: "TTS-MULTI", sellerSku: "MULTI-CHAIN", productName: "Tennis chain", priceCents: 2500 };
}

beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
  // Supplier B gets an approved US warehouse too.
  await prisma.warehouse.update({ where: { id: f.whB.id }, data: { isApprovedShipFrom: true } });
  itemA = (await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "A-CHAIN-20", name: "chain", wholesaleCostCents: 400 } })).id;
  itemB = (await prisma.supplierCatalogItem.create({ data: { supplierId: f.supB.id, supplierSku: "B-TC-20IN", name: "chain", wholesaleCostCents: 250 } })).id;
  sku = await prisma.productVariant.create({ data: { productId: f.chain.id, sku: "MULTI-CHAIN", tiktokSkuId: "TTS-MULTI", title: "Tennis chain 20in", wholesaleCostCents: 0, listPriceCents: 2500, weightGrams: 30 } });
  offerA = await upsertOffer(f.owner.id, { variantId: sku.id, catalogItemId: itemA, warehouseId: f.whA.id, status: "ACTIVE", priority: 1 });
  offerB = await upsertOffer(f.owner.id, { variantId: sku.id, catalogItemId: itemB, warehouseId: f.whB.id, status: "STANDBY", priority: 2 });
  await updateSupplierStock({ catalogItemId: itemA, quantity: 10, via: "STAFF" });
  await updateSupplierStock({ catalogItemId: itemB, quantity: 10, via: "STAFF" });
});

const bal = (warehouseId: string) => prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId: sku.id, warehouseId } } });

describe("supplier-independent sourcing", () => {
  it("sells only through the ACTIVE source; the standby supplier is linked but sells nothing", async () => {
    expect((await bal(f.whA.id)).onHand).toBe(10);
    expect((await bal(f.whB.id)).onHand).toBe(0);
    const id = nextOrderId();
    await placeOrder(f, { orderId: id, items: [lineFor(id)] });
    await drain();
    const line = await prisma.orderLine.findFirstOrThrow({ include: { reservation: true } });
    expect(line.reservation?.warehouseId).toBe(f.whA.id);
    expect(line.unitCostCents).toBe(400); // supplier A's price
    const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: sku.id } });
    expect(v.defaultSupplierId).toBe(f.supA.id);
  });

  it("switching to a cheaper supplier is a data change: new orders go to B, the in-flight order stays with A", async () => {
    const first = nextOrderId();
    await placeOrder(f, { orderId: first, buyer: "x", items: [lineFor(first)] });
    await drain();
    await switchToOffer(f.owner.id, offerB.id);
    const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: sku.id } });
    expect(v.defaultSupplierId).toBe(f.supB.id);
    expect(v.wholesaleCostCents).toBe(250);
    expect((await prisma.supplierOffer.findUniqueOrThrow({ where: { id: offerA.id } })).status).toBe("STANDBY");
    // A keeps exactly the unit committed to the first order; it sells nothing new.
    expect((await bal(f.whA.id)).onHand).toBe(1);
    expect((await bal(f.whA.id)).reserved).toBe(1);
    const second = nextOrderId();
    await placeOrder(f, { orderId: second, buyer: "y", items: [lineFor(second)] });
    await drain();
    const lines = await prisma.orderLine.findMany({ include: { reservation: true, order: true } });
    const byOrder = (oid: string) => lines.find((l) => l.order.tiktokOrderId === oid)!;
    expect(byOrder(first).reservation?.warehouseId).toBe(f.whA.id);
    expect(byOrder(first).unitCostCents).toBe(400);
    expect(byOrder(second).reservation?.warehouseId).toBe(f.whB.id);
    expect(byOrder(second).unitCostCents).toBe(250);
    await fulfil();
    const pkgs = await prisma.package.findMany({ include: { assignment: true } });
    expect(pkgs.map((p) => p.supplierId).sort()).toEqual([f.supA.id, f.supB.id].sort());
    // Each supplier receives its own SKU code for the item.
    for (const p of pkgs) {
      const payload = await buildPayload(p.assignment!.id);
      expect(payload.items[0].supplierSku).toBe(p.supplierId === f.supA.id ? "A-CHAIN-20" : "B-TC-20IN");
    }
  });

  it("a deactivated supplier stops selling at once but keeps its committed units", async () => {
    const id = nextOrderId();
    await placeOrder(f, { orderId: id, items: [lineFor(id)] });
    await drain();
    await setOfferStatus(f.owner.id, offerA.id, "DISABLED");
    expect((await bal(f.whA.id)).onHand).toBe(1);
    const next = nextOrderId();
    await placeOrder(f, { orderId: next, items: [lineFor(next)] });
    await drain();
    // No active source with stock: flagged for review, not substituted.
    const o = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: next } });
    expect(o.internalStatus).toBe("NEEDS_ATTENTION");
  });

  it("refuses to activate one supplier item for two SKUs", async () => {
    const other = await prisma.productVariant.create({ data: { productId: f.chain.id, sku: "OTHER", title: "other", wholesaleCostCents: 0 } });
    await expect(upsertOffer(f.owner.id, { variantId: other.id, catalogItemId: itemA, warehouseId: f.whA.id, status: "ACTIVE" })).rejects.toThrow(/already selling/);
  });
});

describe("live routing (real shop): TikTok's warehouse assignment is binding", () => {
  async function liveSetup() {
    const shop = await prisma.tikTokShop.create({ data: { shopId: "LIVE1", shopName: "Live shop", isMock: false, status: "CONNECTED", grantedScopes: [] } });
    for (const [id, name] of [["TTW-A", "LA"], ["TTW-B", "Miami"]]) await prisma.tikTokWarehouse.create({ data: { id, shopId: shop.id, name } });
    await prisma.warehouse.update({ where: { id: f.whB.id }, data: { tiktokWarehouseId: "TTW-B" } });
    for (const s of [f.supA.id, f.supB.id]) await prisma.supplier.update({ where: { id: s }, data: { integrationStatus: "ACTIVE", partnershipConfirmed: true, approvedForCustomerData: true } });
    await setOfferStatus(f.owner.id, offerB.id, "ACTIVE"); // both suppliers selling; TikTok assigns per order
    return shop;
  }
  const order = (id: string, warehouse: string | undefined, items: TtsOrder["line_items"]): TtsOrder => ({
    id, status: "AWAITING_SHIPMENT", create_time: Math.floor(clock.ms() / 1000), update_time: Math.floor(clock.ms() / 1000), paid_time: Math.floor(clock.ms() / 1000),
    rts_sla_time: Math.floor(clock.ms() / 1000) + 3 * 86400, shipping_type: "TIKTOK", warehouse_id: warehouse, user_id: `buyer-${id}`, is_on_hold_order: false,
    payment: { currency: "USD", original_total_product_price: "25.00", seller_discount: "0.00", platform_discount: "0.00", sub_total: "25.00", shipping_fee: "0.00", tax: "0.00", total_amount: "25.00" },
    line_items: items,
  });
  const li = (id: string) => [{ id: `${id}-1`, sku_id: "TTS-MULTI", seller_sku: "MULTI-CHAIN", product_name: "Tennis chain", original_price: "25.00", sale_price: "25.00", seller_discount: "0.00", platform_discount: "0.00", package_id: `P${id}`, display_status: "AWAITING_SHIPMENT" }];

  it("routes to the supplier at the warehouse TikTok assigned, even when the primary supplier has stock", async () => {
    const shop = await liveSetup();
    const r = await applyOrderSnapshot(shop, order("L1", "TTW-B", li("L1")));
    expect(r.internalStatus).toBe("READY_TO_FULFILL");
    const line = await prisma.orderLine.findFirstOrThrow({ include: { reservation: true } });
    expect(line.reservation?.warehouseId).toBe(f.whB.id);
    expect(line.unitCostCents).toBe(250);
  });

  it("flags for review (never substitutes) when the assigned supplier cannot fulfil", async () => {
    const shop = await liveSetup();
    await updateSupplierStock({ catalogItemId: itemB, quantity: 0, via: "STAFF" });
    const r = await applyOrderSnapshot(shop, order("L2", "TTW-B", li("L2")));
    expect(r.internalStatus).toBe("NEEDS_ATTENTION");
    expect(await prisma.inventoryReservation.count({ where: { status: "ACTIVE" } })).toBe(0);
    expect((await bal(f.whA.id)).reserved).toBe(0); // supplier A was not silently used
  });

  it("refuses live orders without a TikTok warehouse assignment, and sources that are not onboarded", async () => {
    const shop = await liveSetup();
    expect((await applyOrderSnapshot(shop, order("L3", undefined, li("L3")))).internalStatus).toBe("NEEDS_ATTENTION");
    await prisma.supplier.update({ where: { id: f.supB.id }, data: { partnershipConfirmed: false } });
    expect((await applyOrderSnapshot(shop, order("L4", "TTW-B", li("L4")))).internalStatus).toBe("NEEDS_ATTENTION");
  });
});

describe("orders spanning several suppliers", () => {
  it("never combines a TikTok package that also holds another supplier's items (no wasted labels)", async () => {
    await switchToOffer(f.owner.id, offerB.id); // chain → supplier B; bracelets are owned at supplier A
    // The bracelet-only order comes first, so a combine would keep ITS TikTok package and empty the
    // mixed order's package — stranding supplier B's chain on an emptied TikTok package.
    const o2 = nextOrderId();
    await placeOrder(f, { orderId: o2, buyer: "same-buyer", items: [{ lineItemId: `${o2}-1`, skuId: "TTS-2", sellerSku: "TB-4MM-8-GLD", productName: "Bracelet 4mm", priceCents: 1500 }] });
    const o1 = nextOrderId();
    await placeOrder(f, { orderId: o1, buyer: "same-buyer", items: [lineFor(o1, 1), { lineItemId: `${o1}-2`, skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "Bracelet", priceCents: 1200 }] });
    await drain();
    // Worst case seen at 1,000 orders/day: supplier B's package is finalized (label queued) first,
    // then supplier A's package — spanning both orders' TikTok packages — would combine them.
    clock.advance(31 * MINUTE);
    const bPkgFirst = await prisma.package.findFirstOrThrow({ where: { supplierId: f.supB.id } });
    const aPkg = await prisma.package.findFirstOrThrow({ where: { supplierId: f.supA.id } });
    await finalizePackage(bPkgFirst.id);
    await finalizePackage(aPkg.id);
    await fulfil();
    const pkgs = await prisma.package.findMany({ include: { lines: true } });
    expect(pkgs.every((p) => p.labelState === "PURCHASED")).toBe(true);
    // One label per real shipment: the sandbox charged exactly as many labels as we bought.
    const labelled = await prisma.sandboxRecord.findMany({ where: { kind: "package" } });
    const charged = labelled.filter((r) => (r.data as { labelPurchased?: boolean }).labelPurchased);
    expect(charged).toHaveLength(pkgs.length);
    expect(charged.every((r) => ((r.data as { line_item_ids: string[] }).line_item_ids ?? []).length > 0)).toBe(true);
    // Supplier B ships only the chain; supplier A ships the bracelets.
    const bPkg = pkgs.filter((p) => p.supplierId === f.supB.id);
    expect(bPkg.flatMap((p) => p.lines.map((l) => l.sku))).toEqual(["MULTI-CHAIN"]);
  });

  it("splits one order into one package per supplier, each supplier seeing only its own items", async () => {
    await switchToOffer(f.owner.id, offerB.id); // chain ships from supplier B; bracelet is owned stock at supplier A
    const id = nextOrderId();
    await placeOrder(f, { orderId: id, items: [lineFor(id, 1), { lineItemId: `${id}-2`, skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "Bracelet", priceCents: 1200 }] });
    await drain();
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("READY_TO_FULFILL");
    await fulfil();
    const pkgs = await prisma.package.findMany({ include: { lines: true, assignment: true } });
    expect(pkgs).toHaveLength(2);
    expect(new Set(pkgs.map((p) => p.trackingNumber)).size).toBe(2); // two real shipments, two labels
    for (const p of pkgs) {
      expect(p.labelState).toBe("PURCHASED");
      const payload = await buildPayload(p.assignment!.id);
      expect(payload.items).toHaveLength(1);
      expect(payload.items[0].sku).toBe(p.supplierId === f.supB.id ? "MULTI-CHAIN" : "TB-3MM-7-SLV");
      expect(JSON.stringify(payload)).not.toMatch(/price|cost|margin/i);
    }
  });
});
