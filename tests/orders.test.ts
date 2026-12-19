import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { applyOrderSnapshot } from "@/server/orders/ingest";
import { sandboxCreateOrder, sandboxUpdateOrder, sandboxCancelOrder } from "@/server/tiktok/sandbox";
import { balance, drain, placeOrder, resetDb, seedFixture, sendOrderWebhook, nextOrderId, type Fixture } from "./helpers";

let f: Fixture;
beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
});

describe("order intake", () => {
  it("receives an order correctly: verified webhook → authoritative fetch → exact prices → reservation", async () => {
    const o = await placeOrder(f, { shippingFeeCents: 399, taxCents: 105, items: [{ lineItemId: "L1", skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "Bracelet", priceCents: 1210, sellerDiscountCents: 10 }] });
    await drain();
    const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id }, include: { lines: { include: { reservation: true } } } });
    expect(order.internalStatus).toBe("READY_TO_FULFILL");
    expect(order.taxCents).toBe(105);
    expect(order.shippingFeeCents).toBe(399);
    expect(order.lines[0].originalPriceCents).toBe(1210);
    expect(order.lines[0].sellerDiscountCents).toBe(10);
    expect(order.lines[0].unitCostCents).toBe(120); // wholesale 100 + import 20 snapshot
    expect(order.lines[0].reservation?.status).toBe("ACTIVE");
    expect(order.recipientEnc).toMatch(/^v1:/); // PII only stored encrypted
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(1);
    const pkg = await prisma.package.findFirstOrThrow({ where: { lines: { some: { orderId: order.id } } } });
    expect(pkg.status).toBe("OPEN"); // waits for consolidation window, no label yet
    expect(pkg.labelState).toBe("NONE");
  });

  it("rejects webhooks with an invalid signature", async () => {
    const { ingestTikTokWebhook } = await import("@/server/webhooks/tiktok");
    const r = await ingestTikTokWebhook('{"type":1,"data":{"order_id":"1"}}', "deadbeef", { appKey: "test_app_key", appSecret: "test_app_secret" });
    expect(r.status).toBe(401);
    expect(await prisma.webhookEvent.count()).toBe(0);
  });

  it("does not reserve or fulfill unpaid or on-hold orders, then reserves once TikTok reports eligibility", async () => {
    const unpaid = await placeOrder(f, { paid: false });
    const held = await placeOrder(f, { onHold: true });
    await drain();
    expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: unpaid.id } })).internalStatus).toBe("AWAITING_PAYMENT");
    expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: held.id } })).internalStatus).toBe("ON_HOLD");
    expect(await prisma.inventoryReservation.count()).toBe(0);
    expect(await prisma.package.count()).toBe(0);

    clock.advance(60_000);
    await sandboxUpdateOrder(unpaid.id, { status: "AWAITING_SHIPMENT" });
    await sendOrderWebhook(unpaid.id, "AWAITING_SHIPMENT");
    await drain();
    expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: unpaid.id } })).internalStatus).toBe("READY_TO_FULFILL");
    expect(await prisma.inventoryReservation.count()).toBe(1);
  });

  it("ignores duplicate webhooks (same notification id) and processes the order once", async () => {
    const id = nextOrderId();
    await sandboxCreateOrder({ shopId: "SHOP1", orderId: id, buyerId: "b", items: [{ lineItemId: `${id}-1`, skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "x", priceCents: 1200 }] });
    const r1 = await sendOrderWebhook(id, "AWAITING_SHIPMENT", "same-notification");
    const r2 = await sendOrderWebhook(id, "AWAITING_SHIPMENT", "same-notification");
    expect(r1.body.duplicate).toBeUndefined();
    expect(r2.body.duplicate).toBe(true);
    // A different notification for the same state is also harmless.
    await sendOrderWebhook(id, "AWAITING_SHIPMENT", "another-notification");
    await drain();
    expect(await prisma.webhookEvent.count()).toBe(2);
    expect(await prisma.order.count()).toBe(1);
    expect(await prisma.inventoryReservation.count()).toBe(1);
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(1);
  });

  it("ignores out-of-order (stale) snapshots", async () => {
    const o = await placeOrder(f);
    await drain();
    const stale = { ...o, status: "UNPAID", paid_time: undefined };
    clock.advance(60_000);
    const cancelled = await sandboxCancelOrder("SHOP1", o.id);
    // Newer (cancelled) arrives first, then the older snapshot.
    await applyOrderSnapshot(f.shop, cancelled);
    const r = await applyOrderSnapshot(f.shop, stale);
    expect(r.outcome).toBe("stale");
    const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } });
    expect(order.internalStatus).toBe("CANCELLED");
  });

  it("releases inventory and cancels the package when an order is cancelled before fulfillment", async () => {
    const o = await placeOrder(f);
    await drain();
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(1);
    clock.advance(60_000);
    await sandboxCancelOrder("SHOP1", o.id);
    await sendOrderWebhook(o.id, "CANCELLED");
    await drain();
    const b = await balance(f.variants[0].id, f.whA.id);
    expect(b.reserved).toBe(0);
    expect(b.onHand).toBe(50);
    const pkg = await prisma.package.findFirstOrThrow();
    expect(pkg.status).toBe("CANCELLED");
    expect(pkg.labelState).toBe("NONE");
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("CANCELLED");
    expect(await prisma.notification.count({ where: { type: "order.cancelled" } })).toBe(1);
  });

  it("never oversells: simultaneous orders for the final unit → exactly one wins", async () => {
    await prisma.inventoryBalance.update({ where: { variantId_warehouseId: { variantId: f.variants[2].id, warehouseId: f.whA.id } }, data: { onHand: 1 } });
    const orders = await Promise.all(
      Array.from({ length: 6 }, () => {
        const id = nextOrderId();
        return sandboxCreateOrder({ shopId: "SHOP1", orderId: id, buyerId: `b${id}`, items: [{ lineItemId: `${id}-1`, skuId: "TTS-3", sellerSku: "CC-5MM-20-GLD", productName: "Chain", priceCents: 3500 }] });
      }),
    );
    const results = await Promise.all(orders.map((o) => applyOrderSnapshot(f.shop, o)));
    expect(results.filter((r) => r.internalStatus === "READY_TO_FULFILL")).toHaveLength(1);
    expect(results.filter((r) => r.internalStatus === "NEEDS_ATTENTION")).toHaveLength(5);
    const b = await balance(f.variants[2].id, f.whA.id);
    expect(b.reserved).toBe(1);
    expect(b.onHand).toBe(1);
    expect(await prisma.notification.count({ where: { type: "inventory.oversell_prevented" } })).toBe(5);
  });

  it("database constraints refuse negative inventory even if application code is wrong", async () => {
    await expect(prisma.$executeRaw`UPDATE "InventoryBalance" SET "onHand" = -1 WHERE "variantId" = ${f.variants[0].id}`).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE "InventoryBalance" SET "reserved" = "onHand" + 1 WHERE "variantId" = ${f.variants[0].id}`).rejects.toThrow();
  });

  it("flags unmapped SKUs for attention instead of shipping the wrong product", async () => {
    const o = await placeOrder(f, { items: [{ lineItemId: "X1", skuId: "UNKNOWN", sellerSku: "NOPE", productName: "Mystery", priceCents: 999 }] });
    await drain();
    const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } });
    expect(order.internalStatus).toBe("NEEDS_ATTENTION");
    expect(order.needsAttentionReason).toContain("Unmapped SKU");
    expect(await prisma.package.count()).toBe(0);
  });

  it("reserves all-or-nothing for multi-item orders", async () => {
    await prisma.inventoryBalance.update({ where: { variantId_warehouseId: { variantId: f.variants[2].id, warehouseId: f.whA.id } }, data: { onHand: 0 } });
    await placeOrder(f, { items: [
      { lineItemId: "M1", skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "a", priceCents: 1200 },
      { lineItemId: "M2", skuId: "TTS-3", sellerSku: "CC-5MM-20-GLD", productName: "b", priceCents: 3500 },
    ] });
    await drain();
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(0);
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("NEEDS_ATTENTION");
  });
});

describe("multi-supplier routing safeguards", () => {
  const items = [
    { lineItemId: "MS1", skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "Bracelet", priceCents: 1200 },
    { lineItemId: "MS2", skuId: "TTS-3", sellerSku: "CC-5MM-20-GLD", productName: "Chain", priceCents: 3500 },
  ];

  it("routes separate lines to their actual supplier warehouses in sandbox", async () => {
    await prisma.inventoryBalance.update({ where: { variantId_warehouseId: { variantId: f.variants[2].id, warehouseId: f.whA.id } }, data: { onHand: 0 } });
    await prisma.inventoryBalance.create({ data: { variantId: f.variants[2].id, warehouseId: f.whB.id, onHand: 5 } });
    const o = await placeOrder(f, { items });
    await drain();
    const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } });
    expect(order.internalStatus).toBe("READY_TO_FULFILL");
    const packages = await prisma.package.findMany({ include: { lines: true } });
    expect(packages).toHaveLength(2);
    expect(packages.find(p => p.supplierId === f.supA.id)).toMatchObject({ warehouseId: f.whA.id, lines: [{ tiktokLineItemId: "MS1" }] });
    expect(packages.find(p => p.supplierId === f.supB.id)).toMatchObject({ warehouseId: f.whB.id, lines: [{ tiktokLineItemId: "MS2" }] });
  });

  it("does not silently substitute an unmapped explicit warehouse", async () => {
    const o = await placeOrder(f, { warehouseId: "UNKNOWN" });
    await drain();
    const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } });
    expect(order.internalStatus).toBe("NEEDS_ATTENTION");
    expect(order.needsAttentionReason).toContain("warehouse");
    expect(await prisma.inventoryReservation.count()).toBe(0);
    expect(await prisma.package.count()).toBe(0);
  });

  it("retries a rolled-back order after restocking without duplicating reservations", async () => {
    const key = { variantId: f.variants[2].id, warehouseId: f.whA.id };
    await prisma.inventoryBalance.update({ where: { variantId_warehouseId: key }, data: { onHand: 0 } });
    const o = await placeOrder(f, { items });
    await drain();
    expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } })).internalStatus).toBe("NEEDS_ATTENTION");
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(0);
    await prisma.inventoryBalance.update({ where: { variantId_warehouseId: key }, data: { onHand: 5 } });
    expect((await applyOrderSnapshot(f.shop, o)).internalStatus).toBe("READY_TO_FULFILL");
    await applyOrderSnapshot(f.shop, o);
    expect(await prisma.inventoryReservation.count({ where: { status: "ACTIVE" } })).toBe(2);
    expect(await prisma.inventoryReservation.count()).toBe(2);
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(1);
    expect((await balance(f.variants[2].id, f.whA.id)).reserved).toBe(1);
  });

  it("stops orders with conflicting TikTok and seller SKU mappings", async () => {
    const o = await placeOrder(f, { items: [{ ...items[0], sellerSku: f.variants[2].sku }] });
    await drain();
    expect((await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId: o.id } })).internalStatus).toBe("NEEDS_ATTENTION");
    expect(await prisma.inventoryReservation.count()).toBe(0);
  });
});
