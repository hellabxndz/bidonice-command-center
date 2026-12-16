import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { encrypt } from "@/lib/crypto";
import { ForbiddenError } from "@/lib/errors";
import { enqueue } from "@/server/jobs/queue";
import { decideApproval, requeuePackage } from "@/server/automation/approvals";
import { signSupplierBody } from "@/server/suppliers/adapter";
import { ingestSupplierWebhook } from "@/server/suppliers/inbound";
import { loadLabelBySignature, loadLabelForUser } from "@/server/fulfillment/label-access";
import { signedLabelUrl } from "@/server/suppliers/label-links";
import { generateSandboxOrders } from "@/server/demo/generator";
import { sandboxControl } from "@/server/tiktok/sandbox";
import { drain, makeUser, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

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

const asSession = (u: { id: string; email: string; name: string; role: "OWNER" | "MANAGER" | "LIVE_HOST" | "FULFILLMENT_PARTNER"; supplierId: string | null }) => ({ id: u.id, email: u.email, name: u.name, role: u.role, supplierId: u.supplierId });

describe("owner approval decisions", () => {
  async function pendingLabel() {
    await resetDb();
    f = await seedFixture({ onboarded: true });
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { mode: "APPROVAL" } });
    await placeOrder(f);
    await drain();
    await fulfill();
    return prisma.approval.findFirstOrThrow({ where: { type: "LABEL_PURCHASE" } });
  }

  it("approving wakes the parked job and buys exactly one label", async () => {
    const a = await pendingLabel();
    expect(sandboxControl.labelPurchases).toBe(0);
    await decideApproval(a.id, f.owner.id, "OWNER", "APPROVE");
    await drain({ maxAdvanceMs: MINUTE });
    expect(sandboxControl.labelPurchases).toBe(1);
    expect((await prisma.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("CONSUMED");
    await expect(decideApproval(a.id, f.owner.id, "OWNER", "APPROVE")).rejects.toThrow(/already/);
  });

  it("only the owner can decide; rejection holds the package without buying", async () => {
    const a = await pendingLabel();
    const manager = await makeUser("MANAGER");
    await expect(decideApproval(a.id, manager.id, "MANAGER", "APPROVE")).rejects.toBeInstanceOf(ForbiddenError);
    await decideApproval(a.id, f.owner.id, "OWNER", "REJECT", "too expensive");
    await drain({ maxAdvanceMs: 30 * MINUTE });
    const pkg = await prisma.package.findFirstOrThrow();
    expect(pkg.status).toBe("EXCEPTION");
    expect(sandboxControl.labelPurchases).toBe(0);
    // Re-queue after the issue is resolved -> asks for approval again (never silently buys).
    await requeuePackage(pkg.id, f.owner.id);
    await drain({ maxAdvanceMs: MINUTE });
    expect(sandboxControl.labelPurchases).toBe(0);
    expect(await prisma.approval.count({ where: { status: "PENDING" } })).toBe(1);
  });
});

describe("inbound supplier webhooks", () => {
  const SECRET = "supplier-secret-for-tests-0123456789";
  async function sentAssignment() {
    await prisma.supplier.update({ where: { id: f.supA.id }, data: { webhookSecretEnc: encrypt(SECRET) } });
    await placeOrder(f);
    await drain();
    await fulfill();
    return prisma.fulfillmentAssignment.findFirstOrThrow();
  }
  const send = (body: object, opts: { ts?: number; secret?: string; slug?: string } = {}) => {
    const raw = JSON.stringify(body);
    const ts = String(opts.ts ?? Math.floor(clock.ms() / 1000));
    return ingestSupplierWebhook(opts.slug ?? "supplier-a", raw, ts, signSupplierBody(opts.secret ?? SECRET, ts, raw));
  };

  it("applies signed updates once and rejects bad signatures, replays and foreign assignments", async () => {
    const a = await sentAssignment();
    expect((await send({ eventId: "e1", assignmentId: a.id, action: "ACKNOWLEDGE" }, { secret: "wrong" })).status).toBe(401);
    expect((await send({ eventId: "e1", assignmentId: a.id, action: "ACKNOWLEDGE" }, { ts: Math.floor(clock.ms() / 1000) - 3600 })).status).toBe(401);
    expect((await send({ eventId: "e1", assignmentId: a.id, action: "ACKNOWLEDGE" })).status).toBe(200);
    expect((await send({ eventId: "e1", assignmentId: a.id, action: "ACKNOWLEDGE" })).body.duplicate).toBe(true);
    expect((await prisma.fulfillmentAssignment.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("ACKNOWLEDGED");
    // Supplier B cannot touch supplier A's assignment, even with a valid signature of its own.
    await prisma.supplier.update({ where: { id: f.supB.id }, data: { webhookSecretEnc: encrypt("b-secret-b-secret-b-secret-1234") } });
    const r = await send({ eventId: "x1", assignmentId: a.id, action: "PACKED" }, { slug: "supplier-b", secret: "b-secret-b-secret-b-secret-1234" });
    expect(r.status).toBe(404);
    expect((await prisma.fulfillmentAssignment.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("ACKNOWLEDGED");
  });

  it("a supplier hand-off never marks the package shipped", async () => {
    const a = await sentAssignment();
    for (const [i, action] of ["ACKNOWLEDGE", "PACKED", "HANDED_OFF"].entries()) expect((await send({ eventId: `s${i}`, assignmentId: a.id, action })).status).toBe(200);
    const pkg = await prisma.package.findFirstOrThrow();
    expect(pkg.status).toBe("AWAITING_COLLECTION");
    expect((await prisma.order.findFirstOrThrow()).internalStatus).toBe("IN_FULFILLMENT");
  });
});

describe("label access", () => {
  it("scopes label downloads to the assigned, approved supplier and audits every access", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    const pkg = await prisma.package.findFirstOrThrow({ include: { assignment: true } });
    const partnerA = await makeUser("FULFILLMENT_PARTNER", { supplierId: f.supA.id });
    const partnerB = await makeUser("FULFILLMENT_PARTNER", { supplierId: f.supB.id });
    const host = await makeUser("LIVE_HOST");
    const doc = await loadLabelForUser(pkg.id, asSession(partnerA));
    expect(doc.data.subarray(0, 4).toString()).toBe("%PDF");
    await expect(loadLabelForUser(pkg.id, asSession(partnerB))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(loadLabelForUser(pkg.id, asSession(host))).rejects.toBeInstanceOf(ForbiddenError);
    expect(await prisma.auditLog.count({ where: { action: "label.downloaded", entityId: pkg.id } })).toBe(1);

    const link = new URL(signedLabelUrl("http://x", pkg.assignment!.id).url);
    const exp = Number(link.searchParams.get("exp"));
    await expect(loadLabelBySignature(pkg.assignment!.id, exp, link.searchParams.get("sig")!)).resolves.toBeTruthy();
    await expect(loadLabelBySignature(pkg.assignment!.id, exp, "0".repeat(64))).rejects.toBeInstanceOf(ForbiddenError);
    // Cancelled assignment -> the link stops working.
    await prisma.fulfillmentAssignment.update({ where: { id: pkg.assignment!.id }, data: { status: "CANCELLED" } });
    await expect(loadLabelBySignature(pkg.assignment!.id, exp, link.searchParams.get("sig")!)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(loadLabelForUser(pkg.id, asSession(partnerA))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("real (non-simulated) labels are withheld from suppliers not approved for customer data", async () => {
    await placeOrder(f);
    await drain();
    await fulfill();
    const pkg = await prisma.package.update({ where: { id: (await prisma.package.findFirstOrThrow()).id }, data: { isSimulated: false } });
    const partnerA = await makeUser("FULFILLMENT_PARTNER", { supplierId: f.supA.id });
    await expect(loadLabelForUser(pkg.id, asSession(partnerA))).rejects.toBeInstanceOf(ForbiddenError);
    await prisma.supplier.update({ where: { id: f.supA.id }, data: { approvedForCustomerData: true } });
    await expect(loadLabelForUser(pkg.id, asSession(partnerA))).resolves.toBeTruthy();
  });
});

describe("DEMO data generator", () => {
  it("creates simulated orders through the real ingest path, and only in DEMO mode", async () => {
    const n = await generateSandboxOrders(f.owner.id, 4);
    expect(n).toBe(4);
    const orders = await prisma.order.findMany();
    expect(orders).toHaveLength(4);
    expect(orders.every((o) => o.isSimulated)).toBe(true);
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { mode: "APPROVAL" } });
    await expect(generateSandboxOrders(f.owner.id, 1)).rejects.toThrow(/DEMO/);
  });
});
