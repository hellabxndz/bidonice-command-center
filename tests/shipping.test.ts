import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, MINUTE, HOUR, DAY } from "@/lib/clock";
import { enqueue } from "@/server/jobs/queue";
import { purchaseLabel } from "@/server/fulfillment/labels";
import { finalizePackage } from "@/server/fulfillment/consolidation";
import { emergencyPause, resumeAutomation, setAutomationMode } from "@/server/automation/control";
import { sandboxControl, sandboxCarrierScan, sandboxCancelOrder, sandboxUpdateOrder } from "@/server/tiktok/sandbox";
import { applySupplierAction } from "@/server/suppliers/dispatch";
import { storage } from "@/server/storage";
import { startLiveSession, endLiveSession } from "@/server/live/sessions";
import { balance, drain, placeOrder, resetDb, seedFixture, sendOrderWebhook, type Fixture } from "./helpers";

let f: Fixture;
beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
});

/** Moves past the consolidation window and runs the fulfillment queue. */
async function fulfill() {
  clock.advance(31 * MINUTE);
  await enqueue("fulfillment.evaluate", {});
  await drain({ maxAdvanceMs: 10 * MINUTE });
}

describe("shipping labels", () => {
  it("generates a label after the consolidation window, stores the document privately and dispatches to the supplier", async () => {
    await placeOrder(f);
    await drain();
    expect(sandboxControl.labelPurchases).toBe(0); // not immediately after the sale
    await fulfill();
    const pkg = await prisma.package.findFirstOrThrow({ include: { assignment: true, labelAttempts: true } });
    expect(pkg.labelState).toBe("PURCHASED");
    expect(pkg.trackingNumber).toMatch(/^SIM-/); // DEMO mode: clearly simulated
    expect(pkg.isSimulated).toBe(true);
    expect(pkg.status).toBe("SUPPLIER_NOTIFIED");
    expect(pkg.assignment?.status).toBe("SENT");
    expect(pkg.labelAttempts.filter((a) => a.successMarker)).toHaveLength(1);
    const doc = await (await storage()).get(pkg.labelStorageKey!);
    expect(doc!.data.subarray(0, 4).toString()).toBe("%PDF");
    expect(doc!.data.toString("latin1")).toContain("SIMULATED - NOT A VALID SHIPPING LABEL");
    // Label purchased ≠ shipped.
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("IN_FULFILLMENT");
    expect(sandboxControl.labelPurchases).toBe(1);
  });

  it("prevents duplicate label purchases under concurrency", async () => {
    await placeOrder(f);
    await drain();
    clock.advance(31 * MINUTE);
    const pkg = await prisma.package.findFirstOrThrow();
    await prisma.package.update({ where: { id: pkg.id }, data: { status: "FINALIZED", weightGrams: 50 } });
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => purchaseLabel(pkg.id)));
    expect(outcomes.filter((o) => o === "PURCHASED")).toHaveLength(1);
    expect(sandboxControl.labelPurchases).toBe(1);
    expect(await purchaseLabel(pkg.id)).toBe("ALREADY_PURCHASED");
    expect(sandboxControl.labelPurchases).toBe(1);
  });

  it("timeout where TikTok actually bought the label → verified and recovered, never bought twice", async () => {
    sandboxControl.labelTimeoutRate = 1;
    sandboxControl.ghostSuccessOnTimeout = true;
    await placeOrder(f);
    await drain();
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 0 });
    let pkg = await prisma.package.findFirstOrThrow({ include: { labelAttempts: true } });
    expect(pkg.labelState).toBe("NEEDS_VERIFICATION");
    sandboxControl.labelTimeoutRate = 0;
    await drain({ maxAdvanceMs: 10 * MINUTE });
    pkg = await prisma.package.findFirstOrThrow({ include: { labelAttempts: true } });
    expect(pkg.labelState).toBe("PURCHASED");
    expect(pkg.labelAttempts.map((a) => a.state)).toEqual(["RECOVERED"]);
    expect(sandboxControl.labelPurchases).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "label.recovered" } })).toBe(1);
    // The recovered label keeps the cost TikTok charged (quoted price), so profit is not overstated.
    const charged = (await prisma.sandboxRecord.findFirstOrThrow({ where: { kind: "package", key: pkg.tiktokPackageId! } })).data as { labelCostCents: number };
    expect(pkg.labelCostCents).toBeGreaterThan(0);
    expect(pkg.labelCostCents).toBe(charged.labelCostCents);
  });

  it("timeout where nothing was bought → confirmed absent, then exactly one retry purchase", async () => {
    sandboxControl.labelTimeoutRate = 1;
    sandboxControl.ghostSuccessOnTimeout = false;
    await placeOrder(f);
    await drain();
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 0 });
    expect(sandboxControl.labelPurchases).toBe(0);
    sandboxControl.labelTimeoutRate = 0;
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const pkg = await prisma.package.findFirstOrThrow({ include: { labelAttempts: { orderBy: { attemptNumber: "asc" } } } });
    expect(pkg.labelState).toBe("PURCHASED");
    expect(pkg.labelAttempts.map((a) => a.state)).toEqual(["FAILED", "SUCCEEDED"]);
    expect(sandboxControl.labelPurchases).toBe(1);
  });

  it("does not buy a label for an order cancelled during the consolidation window", async () => {
    const o = await placeOrder(f);
    await drain();
    clock.advance(10 * MINUTE);
    await sandboxCancelOrder("SHOP1", o.id); // no webhook delivered — finalize refresh must catch it
    await fulfill();
    expect(sandboxControl.labelPurchases).toBe(0);
    expect((await prisma.package.findFirstOrThrow()).status).toBe("CANCELLED");
    expect((await balance(f.variants[0].id, f.whA.id)).reserved).toBe(0);
  });

  it("cancellation after label purchase stops the supplier and raises a critical alert", async () => {
    const o = await placeOrder(f);
    await drain();
    await fulfill();
    clock.advance(MINUTE);
    await sandboxCancelOrder("SHOP1", o.id);
    await sendOrderWebhook(o.id, "CANCELLED");
    await drain();
    const pkg = await prisma.package.findFirstOrThrow({ include: { assignment: true } });
    expect(pkg.status).toBe("EXCEPTION");
    expect(pkg.assignment?.status).toBe("CANCELLED");
    expect(await prisma.notification.count({ where: { type: "fulfillment.cancelled_after_label" } })).toBe(1);
  });
});

describe("package consolidation", () => {
  it("combines one buyer's purchases during a LIVE into a single package after the LIVE ends", async () => {
    const session = await startLiveSession(f.owner.id, { title: "Friday ice" });
    for (let i = 0; i < 4; i++) {
      await placeOrder(f, { buyer: "repeat-buyer" });
      clock.advance(5 * MINUTE);
    }
    await placeOrder(f, { buyer: "someone-else" });
    await drain();
    expect(await prisma.package.count({ where: { status: "OPEN" } })).toBe(2);
    // Still live: nothing is finalized even after a while.
    clock.advance(45 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 0 });
    expect(sandboxControl.labelPurchases).toBe(0);
    await endLiveSession(f.owner.id, session.id);
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const pkgs = (await prisma.package.findMany({ include: { lines: true } })).sort((a, b) => b.lines.length - a.lines.length);
    expect(pkgs).toHaveLength(2);
    expect(pkgs[0].lines).toHaveLength(4);
    expect(new Set(pkgs[0].lines.map((l) => l.tiktokPackageId)).size).toBe(1); // combined on the TikTok side too
    expect(pkgs.every((p) => p.labelState === "PURCHASED")).toBe(true);
    expect(sandboxControl.labelPurchases).toBe(2); // two labels, not five
    expect(await prisma.auditLog.count({ where: { action: "package.combined" } })).toBe(1);
  });

  it("splits when TikTok does not list the packages as combinable", async () => {
    // Same buyer, address and mapped warehouse for us, but TikTok does not list the packages as
    // combinable (here: a different shipping type on one order). TikTok's view wins: split.
    await placeOrder(f, { buyer: "b1", warehouseId: "TTW-A" });
    const second = await placeOrder(f, { buyer: "b1", warehouseId: "TTW-A" });
    await drain();
    await sandboxUpdateOrder(second.id, { shipping_type: "SELLER" });
    expect(await prisma.package.count()).toBe(1);
    clock.advance(31 * MINUTE);
    const pkg = await prisma.package.findFirstOrThrow();
    expect(await finalizePackage(pkg.id)).toBe("SPLIT");
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const pkgs = await prisma.package.findMany({ include: { lines: true } });
    expect(pkgs).toHaveLength(2);
    expect(pkgs.every((p) => p.lines.length === 1 && p.labelState === "PURCHASED")).toBe(true);
    expect(sandboxControl.labelPurchases).toBe(2);
  });

  it("finalizes before the dispatch deadline even if the window would be longer", async () => {
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { finalizeAfterLiveMinutes: 600 } });
    await placeOrder(f, { shipBySeconds: 14 * 3600 }); // ship-by in 14h, safety 12h -> finalize within ~2h
    await drain();
    const pkg = await prisma.package.findFirstOrThrow();
    expect(pkg.finalizeAfter!.getTime()).toBeLessThanOrEqual(clock.ms() + 2 * HOUR + 1000);
  });
});

describe("tracking and delivery", () => {
  async function shippedPackage() {
    await placeOrder(f);
    await drain();
    await fulfill();
    return prisma.package.findFirstOrThrow({ include: { assignment: true } });
  }

  it("supplier handoff is not shipment; only a real carrier scan moves stock and status", async () => {
    const pkg = await shippedPackage();
    const actor = { supplierId: f.supA.id, via: "PORTAL" as const };
    await applySupplierAction(pkg.assignment!.id, actor, "ACKNOWLEDGE");
    await applySupplierAction(pkg.assignment!.id, actor, "PACKED");
    await applySupplierAction(pkg.assignment!.id, actor, "HANDED_OFF");
    let p = await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } });
    expect(p.status).toBe("AWAITING_COLLECTION");
    expect((await balance(f.variants[0].id, f.whA.id)).sold).toBe(0);
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).status).toBe("AWAITING_COLLECTION"); // LABEL_CREATED only

    clock.advance(HOUR);
    await sandboxCarrierScan(pkg.tiktokPackageId!, "PICKED_UP", "Accepted at origin facility");
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    p = await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } });
    expect(p.status).toBe("IN_TRANSIT");
    const b = await balance(f.variants[0].id, f.whA.id);
    expect(b).toMatchObject({ onHand: 49, reserved: 0, sold: 1 });
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("SHIPPED");

    // Re-sync is idempotent: stock is consumed once.
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await balance(f.variants[0].id, f.whA.id)).sold).toBe(1);
  });

  it("confirms delivery from carrier tracking", async () => {
    const pkg = await shippedPackage();
    clock.advance(HOUR);
    await sandboxCarrierScan(pkg.tiktokPackageId!, "PICKED_UP");
    clock.advance(2 * DAY);
    await sandboxCarrierScan(pkg.tiktokPackageId!, "DELIVERED", "Delivered, front door");
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).status).toBe("DELIVERED");
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("DELIVERED");
    expect(await prisma.notification.count({ where: { type: "shipping.delivered" } })).toBe(1);
  });

  it("flags stalled shipments as delayed, then possibly lost", async () => {
    const pkg = await shippedPackage();
    clock.advance(HOUR);
    await sandboxCarrierScan(pkg.tiktokPackageId!, "PICKED_UP");
    clock.advance(5 * DAY);
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).status).toBe("DELAYED");
    clock.advance(6 * DAY);
    await enqueue("tracking.sync", { packageId: pkg.id });
    await drain();
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).status).toBe("LOST");
    expect(await prisma.afterSaleCase.count({ where: { type: "LOST_PACKAGE" } })).toBe(1);
  });
});

describe("automation modes and emergency pause", () => {
  it("emergency pause stops label purchases without losing pending orders; resume completes them", async () => {
    await placeOrder(f);
    await drain();
    await emergencyPause(f.owner.id, "Supplier issue");
    await fulfill();
    expect(sandboxControl.labelPurchases).toBe(0);
    const parked = await prisma.job.findFirstOrThrow({ where: { type: "label.purchase" } });
    expect(parked.status).toBe("PENDING");
    expect(parked.lastError).toContain("PARKED: Automation paused");
    expect(parked.attempts).toBe(0); // parking does not burn retries
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("IN_FULFILLMENT");
    await resumeAutomation(f.owner.id);
    await drain({ maxAdvanceMs: 10 * MINUTE });
    expect(sandboxControl.labelPurchases).toBe(1);
  });

  it("APPROVAL mode waits for the owner before buying a real label", async () => {
    f = await (async () => { await resetDb(); return seedFixture({ onboarded: true }); })();
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { mode: "APPROVAL" } });
    await placeOrder(f);
    await drain();
    await fulfill();
    const pkg = await prisma.package.findFirstOrThrow();
    expect(pkg.status).toBe("LABEL_PENDING_APPROVAL");
    expect(sandboxControl.labelPurchases).toBe(0);
    const approval = await prisma.approval.findFirstOrThrow({ where: { type: "LABEL_PURCHASE", entityId: pkg.id } });
    expect(approval.status).toBe("PENDING");
    expect(approval.amountCents).toBeGreaterThan(0);
    // Repeated attempts don't create duplicate approval requests.
    await drain({ maxAdvanceMs: 30 * MINUTE });
    expect(await prisma.approval.count()).toBe(1);
    await prisma.approval.update({ where: { id: approval.id }, data: { status: "APPROVED", pendingKey: null, decidedById: f.owner.id, decidedAt: clock.now() } });
    await prisma.job.updateMany({ where: { status: "PENDING" }, data: { runAt: clock.now() } });
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const after = await prisma.package.findFirstOrThrow();
    expect(after.labelState).toBe("PURCHASED");
    expect(after.isSimulated).toBe(false); // real path (sandbox shop stands in for TikTok here)
    expect((await prisma.approval.findFirstOrThrow()).status).toBe("CONSUMED");
  });

  it("refuses AUTOPILOT until every readiness check passes", async () => {
    await expect(setAutomationMode(f.owner.id, "AUTOPILOT")).rejects.toThrow(/prerequisites/);
    expect((await prisma.automationSettings.findFirstOrThrow()).mode).toBe("DEMO");
  });
});
