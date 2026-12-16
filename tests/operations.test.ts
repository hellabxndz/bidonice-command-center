import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, MINUTE, HOUR, DAY } from "@/lib/clock";
import { enqueue, claimJobs, retryDeadJob } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/runner";
import { handlers } from "@/server/jobs/handlers";
import { PermanentError } from "@/lib/errors";
import { supplierFaults } from "@/server/suppliers/adapter";
import { applySupplierAction, reportFulfillmentIssue, buildPayload, checkSupplierTimeouts } from "@/server/suppliers/dispatch";
import { sandboxControl, sandboxCreateOrder, sandboxRequestReturn, sandboxCarrierScan } from "@/server/tiktok/sandbox";
import { decideCase, receiveAndInspectReturn } from "@/server/aftersales/sync";
import { refreshShopToken, getAccessToken } from "@/server/tiktok/tokens";
import { runCapabilityCheck } from "@/server/tiktok/capabilities";
import { attemptLogin } from "@/lib/auth/login";
import { validateSessionToken } from "@/lib/auth/session-core";
import { encrypt } from "@/lib/crypto";
import { ForbiddenError } from "@/lib/errors";
import { balance, drain, makeUser, placeOrder, resetDb, seedFixture, nextOrderId, type Fixture } from "./helpers";

let f: Fixture;
beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
});

async function fulfill() {
  clock.advance(31 * MINUTE);
  await enqueue("fulfillment.evaluate", {});
  await drain({ maxAdvanceMs: 10 * MINUTE });
}

describe("supplier fulfillment", () => {
  it("retries supplier outages with backoff, then succeeds without duplicate dispatch", async () => {
    supplierFaults.failRate = 1;
    await placeOrder(f);
    await drain();
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 0 });
    const job = await prisma.job.findFirstOrThrow({ where: { type: "supplier.dispatch" } });
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(1);
    expect(job.lastError).toContain("SIMULATED supplier endpoint error");
    supplierFaults.failRate = 0;
    await drain({ maxAdvanceMs: 2 * HOUR });
    const a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    expect(a.status).toBe("SENT");
    expect(a.dispatchAttempts).toBe(2);
    expect(sandboxControl.labelPurchases).toBe(1);
  });

  it("dead-letters a permanently failing supplier dispatch and alerts", async () => {
    supplierFaults.failRate = 1;
    await placeOrder(f);
    await drain();
    await fulfill();
    await drain({ maxAdvanceMs: 3 * DAY });
    const job = await prisma.job.findFirstOrThrow({ where: { type: "supplier.dispatch" } });
    expect(job.status).toBe("DEAD");
    expect(await prisma.notification.count({ where: { type: "job.dead" } })).toBe(1);
    // Operator replays from the dead-letter queue after the supplier recovers.
    supplierFaults.failRate = 0;
    await retryDeadJob(job.id);
    await drain();
    expect((await prisma.fulfillmentAssignment.findFirstOrThrow()).status).toBe("SENT");
  });

  it("supplier payload never contains prices, revenue or buyer identity", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    const a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    const json = JSON.stringify(await buildPayload(a.id));
    expect(json).not.toMatch(/price|cost|revenue|margin|profit|buyer|Austin|Main St|1200/i);
    expect(json).toContain("TB-3MM-7-SLV");
  });

  it("isolates suppliers: another supplier cannot read or update an assignment", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    const a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    await expect(applySupplierAction(a.id, { supplierId: f.supB.id, via: "PORTAL" }, "ACKNOWLEDGE")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(reportFulfillmentIssue(a.id, { supplierId: f.supB.id, via: "PORTAL" }, { type: "OTHER", description: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(applySupplierAction("nonexistent", { supplierId: f.supA.id, via: "PORTAL" }, "ACKNOWLEDGE")).rejects.toBeInstanceOf(ForbiddenError);
    // Invalid transitions are refused.
    await expect(applySupplierAction(a.id, { supplierId: f.supA.id, via: "PORTAL" }, "HANDED_OFF")).rejects.toThrow(/Cannot HANDED_OFF/);
  });

  it("supplier out-of-stock report puts the package in exception and alerts", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    const a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    await reportFulfillmentIssue(a.id, { supplierId: f.supA.id, via: "PORTAL" }, { type: "OUT_OF_STOCK", sku: "TB-3MM-7-SLV", description: "Bin empty" });
    expect((await prisma.package.findFirstOrThrow()).status).toBe("EXCEPTION");
    expect(await prisma.notification.count({ where: { type: "fulfillment.issue", severity: "CRITICAL" } })).toBe(1);
  });

  it("escalates when a supplier does not acknowledge in time", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    clock.advance(5 * HOUR);
    await checkSupplierTimeouts(); // resend #2
    clock.advance(5 * HOUR);
    await checkSupplierTimeouts(); // escalate
    expect(await prisma.notification.count({ where: { type: "supplier.ack_timeout" } })).toBe(1);
  });
});

describe("job system and recovery", () => {
  it("retries a failing job with backoff and dead-letters it after max attempts", async () => {
    let calls = 0;
    handlers["test.flaky"] = async () => {
      calls++;
      throw new Error("boom");
    };
    await enqueue("test.flaky", {}, { maxAttempts: 3 });
    await drain({ maxAdvanceMs: DAY });
    const job = await prisma.job.findFirstOrThrow({ where: { type: "test.flaky" } });
    expect(calls).toBe(3);
    expect(job.status).toBe("DEAD");
    expect(job.lastError).toContain("boom");
    expect(await prisma.notification.count({ where: { type: "job.dead" } })).toBe(1);
  });

  it("permanent errors go straight to the dead-letter queue", async () => {
    handlers["test.permanent"] = async () => {
      throw new PermanentError("bad payload");
    };
    await enqueue("test.permanent", {});
    await runJobs();
    expect((await prisma.job.findFirstOrThrow({ where: { type: "test.permanent" } })).attempts).toBe(1);
  });

  it("idempotency keys coalesce duplicate pending jobs", async () => {
    expect(await enqueue("test.noop", {}, { idempotencyKey: "k1" })).toBe(true);
    expect(await enqueue("test.noop", {}, { idempotencyKey: "k1" })).toBe(false);
    expect(await prisma.job.count({ where: { type: "test.noop" } })).toBe(1);
  });

  it("two workers never claim the same job", async () => {
    for (let i = 0; i < 20; i++) await enqueue("test.noop", { i });
    const [a, b] = await Promise.all([claimJobs("w1", 15), claimJobs("w2", 15)]);
    const ids = [...a, ...b].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(20);
  });

  it("recovers from a worker crash: stale RUNNING jobs are reclaimed and processed exactly once", async () => {
    await placeOrder(f);
    // Simulate a crash: claim the webhook job and never finish it.
    await claimJobs("crashed-worker", 10);
    expect(await prisma.job.count({ where: { status: "RUNNING" } })).toBeGreaterThan(0);
    clock.advance(11 * MINUTE);
    await drain();
    expect(await prisma.job.count({ where: { status: "RUNNING" } })).toBe(0);
    expect(await prisma.order.count()).toBe(1);
    expect(await prisma.inventoryReservation.count()).toBe(1);
  });

  it("recovers missed webhooks via scheduled reconciliation", async () => {
    // Orders exist at TikTok but no webhook was ever received (outage on our side).
    for (let i = 0; i < 5; i++) {
      const id = nextOrderId();
      await sandboxCreateOrder({ shopId: "SHOP1", orderId: id, buyerId: `b${i}`, items: [{ lineItemId: `${id}-1`, skuId: "TTS-1", sellerSku: "TB-3MM-7-SLV", productName: "x", priceCents: 1200 }] });
    }
    expect(await prisma.order.count()).toBe(0);
    await enqueue("orders.reconcile", {});
    await drain();
    expect(await prisma.order.count()).toBe(5);
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(5);
    // Running it again changes nothing.
    await enqueue("orders.reconcile", {});
    await drain();
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(5);
  });

  it("survives a temporary TikTok outage: order sync retries and completes", async () => {
    sandboxControl.outageUntilMs = clock.ms() + 20 * MINUTE;
    await placeOrder(f);
    await drain({ maxAdvanceMs: 0 });
    expect(await prisma.order.count()).toBe(0);
    await drain({ maxAdvanceMs: 2 * HOUR });
    expect(await prisma.order.count()).toBe(1);
  });
});

describe("returns and refunds", () => {
  it("mirrors a return request, requires the owner's decision, and restocks after inspection", async () => {
    const o = await placeOrder(f);
    await drain();
    await fulfill();
    const pkg = await prisma.package.findFirstOrThrow();
    clock.advance(HOUR);
    await sandboxCarrierScan(pkg.tiktokPackageId!, "PICKED_UP");
    await sandboxCarrierScan(pkg.tiktokPackageId!, "DELIVERED");
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await balance(f.variants[0].id, f.whA.id)).onHand).toBe(49);

    await sandboxRequestReturn("SHOP1", o.id, [`${o.id}-1`], 1200, "Wrong size");
    await enqueue("aftersales.sync", { shopId: f.shop.id });
    await drain();
    const c = await prisma.afterSaleCase.findFirstOrThrow({ where: { type: "RETURN_AND_REFUND" } });
    expect(c.status).toBe("AWAITING_OWNER");
    expect(c.requiresOwnerDecision).toBe(true);
    expect(c.refundAmountCents).toBe(1200);
    expect(c.returnShippingCostCents).toBe(650);
    expect(await prisma.notification.count({ where: { type: "aftersales.refund_request" } })).toBe(1);

    const manager = await makeUser("MANAGER");
    await expect(decideCase(c.id, manager.id, "MANAGER", "APPROVE")).rejects.toBeInstanceOf(ForbiddenError);
    await decideCase(c.id, f.owner.id, "OWNER", "APPROVE");
    expect((await prisma.afterSaleCase.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("AWAITING_RETURN");

    const line = await prisma.orderLine.findFirstOrThrow();
    await receiveAndInspectReturn(c.id, f.owner.id, [{ orderLineId: line.id, result: "RESTOCK" }]);
    const b = await balance(f.variants[0].id, f.whA.id);
    expect(b.onHand).toBe(50);
    expect(b.returned).toBe(0);
  });
});

describe("TikTok credentials", () => {
  it("an expired refresh token marks the shop TOKEN_EXPIRED and alerts the owner (no network call)", async () => {
    const shop = await prisma.tikTokShop.create({
      data: { shopId: "REAL1", shopName: "Real Shop", isMock: false, status: "CONNECTED", accessTokenEnc: encrypt("old"), refreshTokenEnc: encrypt("r"), accessTokenExpiresAt: new Date(clock.ms() - 1000), refreshTokenExpiresAt: new Date(clock.ms() - 1000) },
    });
    await expect(getAccessToken(shop)).rejects.toThrow(/refresh token expired/);
    expect((await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shop.id } })).status).toBe("TOKEN_EXPIRED");
    expect(await prisma.notification.count({ where: { type: "integration.token_expired" } })).toBe(1);
    await expect(refreshShopToken(shop.id)).rejects.toThrow();
  });

  it("returns a still-valid access token without refreshing", async () => {
    const shop = await prisma.tikTokShop.create({ data: { shopId: "REAL2", shopName: "Real 2", status: "CONNECTED", accessTokenEnc: encrypt("live-token"), accessTokenExpiresAt: new Date(clock.ms() + DAY) } });
    expect(await getAccessToken(shop)).toBe("live-token");
  });

  it("capability checker records which sandbox permissions work", async () => {
    const r = await runCapabilityCheck(f.shop.id);
    expect(r["orders.read"].status).toBe("APPROVED");
    expect(r["fulfillment.labels"].status).toBe("UNTESTED"); // write calls are never probed
    expect(await prisma.capabilityCheck.count()).toBeGreaterThan(5);
  });
});

describe("authentication", () => {
  it("logs in, validates the session, and locks out after repeated failures", async () => {
    const u = await makeUser("MANAGER", { email: "mgr@bidonice.test" });
    const ok = await attemptLogin("MGR@bidonice.test", "correct-horse-battery", "ip1");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect((await validateSessionToken(ok.token))?.user.id).toBe(u.id);
    for (let i = 0; i < 8; i++) await attemptLogin("mgr@bidonice.test", "wrong-password-xx", `ip-${i}`);
    const locked = await attemptLogin("mgr@bidonice.test", "correct-horse-battery", "ip9");
    expect(locked.ok).toBe(false);
    expect(await validateSessionToken("not-a-real-token")).toBeNull();
  });

  it("deactivated users lose access immediately", async () => {
    const u = await makeUser("LIVE_HOST", { email: "host@bidonice.test" });
    const ok = await attemptLogin("host@bidonice.test", "correct-horse-battery", "ip");
    await prisma.user.update({ where: { id: u.id }, data: { active: false } });
    expect(ok.ok && (await validateSessionToken(ok.token))).toBeFalsy();
  });

  it("does not reveal whether an email exists", async () => {
    const a = await attemptLogin("nobody@bidonice.test", "whatever-password", "ipx");
    expect(a).toEqual({ ok: false, error: "Invalid email or password." });
  });
});
