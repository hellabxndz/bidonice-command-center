import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { hmacSha256Hex } from "@/lib/crypto";
import { applyOrderSnapshot } from "@/server/orders/ingest";
import { ingestTikTokWebhook } from "@/server/webhooks/tiktok";
import { dispatchToSupplier } from "@/server/suppliers/dispatch";
import { sandboxCreateOrder } from "@/server/tiktok/sandbox";
import { enqueue } from "@/server/jobs/queue";
import { balance, drain, nextOrderId, resetDb, seedFixture, type Fixture } from "./helpers";

let f: Fixture;
beforeEach(async () => {
  await resetDb();
  f = await seedFixture({ stock: 5 });
});

const mkOrder = (buyer: string) => {
  const id = nextOrderId();
  const v = f.variants[0];
  return sandboxCreateOrder({ shopId: "SHOP1", orderId: id, buyerId: buyer, address: { name: "B", line1: "1 St", city: "Austin", state: "TX", zip: "73301" }, items: [{ lineItemId: `${id}-1`, skuId: v.tiktokSkuId!, sellerSku: v.sku, productName: v.title, priceCents: 1200 }] });
};

describe("simultaneous purchases and duplicate events", () => {
  it("20 buyers racing for the last 5 units: exactly 5 orders reserve, none oversell", async () => {
    const orders = await Promise.all(Array.from({ length: 20 }, (_, i) => mkOrder(`racer-${i}`)));
    const results = await Promise.allSettled(orders.map((o) => applyOrderSnapshot(f.shop, o)));
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const statuses = (await prisma.order.findMany()).map((o) => o.internalStatus);
    expect(statuses.filter((s) => s === "READY_TO_FULFILL")).toHaveLength(5);
    expect(statuses.filter((s) => s === "NEEDS_ATTENTION")).toHaveLength(15);
    const b = await balance(f.variants[0].id, f.whA.id);
    expect(b.reserved).toBe(5);
    expect(b.onHand).toBe(5);
    expect(await prisma.inventoryReservation.count({ where: { status: "ACTIVE" } })).toBe(5);
  });

  it("the same webhook delivered 10 times at once creates one event and one order", async () => {
    const o = await mkOrder("dup");
    const body = JSON.stringify({ type: 1, tts_notification_id: "same-notification", shop_id: "SHOP1", timestamp: Math.floor(clock.ms() / 1000), data: { order_id: o.id, order_status: o.status } });
    const sig = hmacSha256Hex("test_app_secret", "test_app_key" + body);
    const results = await Promise.all(Array.from({ length: 10 }, () => ingestTikTokWebhook(body, sig, { appKey: "test_app_key", appSecret: "test_app_secret" })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => (r.body as { duplicate?: boolean }).duplicate)).toHaveLength(9);
    expect(await prisma.webhookEvent.count()).toBe(1);
    await drain();
    expect(await prisma.order.count()).toBe(1);
    expect(await prisma.inventoryReservation.count()).toBe(1);
  });

  it("the same order snapshot applied concurrently reserves once", async () => {
    const o = await mkOrder("same");
    await Promise.all(Array.from({ length: 6 }, () => applyOrderSnapshot(f.shop, o)));
    expect(await prisma.order.count()).toBe(1);
    expect(await prisma.inventoryReservation.count()).toBe(1);
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(1);
  });

  it("five overlapping dispatches of one package send it to the supplier exactly once", async () => {
    const o = await mkOrder("disp");
    await applyOrderSnapshot(f.shop, o);
    clock.advance(31 * MINUTE);
    // Stop before dispatch: run finalize + label only.
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const pkg = await prisma.package.findFirstOrThrow({ include: { assignment: true } });
    // Reset the assignment to PENDING to replay dispatch under contention.
    await prisma.fulfillmentAssignment.update({ where: { id: pkg.assignment!.id }, data: { status: "PENDING", sentAt: null } });
    await prisma.auditLog.deleteMany({ where: { action: "supplier.dispatched" } });
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => dispatchToSupplier(pkg.id)));
    const values = outcomes.map((r) => (r.status === "fulfilled" ? r.value : "ERROR"));
    expect(values.filter((v) => v === "SENT")).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: "supplier.dispatched" } })).toBe(1);
    expect((await prisma.fulfillmentAssignment.findFirstOrThrow()).status).toBe("SENT");
  });
});
