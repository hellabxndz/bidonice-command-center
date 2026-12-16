import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import type { Role } from "@/generated/prisma/enums";
import { enqueue } from "../jobs/queue";
import { approvePurchaseOrder } from "../inventory/purchasing";
import { notify } from "../notifications/notify";

const JOB_FOR: Record<string, string> = { LABEL_PURCHASE: "label.purchase", FULFILLMENT_RELEASE: "supplier.dispatch" };

/** Wake the parked job for an entity (or enqueue one) so an approval takes effect immediately. */
async function wake(type: string, packageId: string) {
  const woke = await prisma.job.updateMany({
    where: { type, status: "PENDING", payload: { path: ["packageId"], equals: packageId } },
    data: { runAt: clock.now() },
  });
  if (woke.count === 0) await enqueue(type, { packageId }, { idempotencyKey: `${type}:${packageId}`, priority: 50 });
}

/**
 * Owner decision on a pending approval. Approving only *allows* the action: the job that
 * requested it re-runs and goes through every safety check again (pause, order eligibility,
 * duplicate-label protection) before anything is purchased.
 */
export async function decideApproval(approvalId: string, userId: string, role: Role, decision: "APPROVE" | "REJECT", note?: string) {
  if (role !== "OWNER") throw new ForbiddenError("Only the owner decides approvals");
  const a = await prisma.approval.findUniqueOrThrow({ where: { id: approvalId } });
  if (a.status !== "PENDING") throw new PermanentError(`Approval already ${a.status.toLowerCase()}`);

  if (a.type === "PURCHASE_ORDER") {
    if (decision === "APPROVE") {
      await approvePurchaseOrder(a.entityId, userId, role);
    } else {
      await prisma.$transaction([
        prisma.purchaseOrder.updateMany({ where: { id: a.entityId, status: "PENDING_APPROVAL" }, data: { status: "CANCELLED" } }),
        prisma.approval.update({ where: { id: a.id }, data: { status: "REJECTED", decidedById: userId, decidedAt: clock.now(), note, pendingKey: null } }),
      ]);
    }
  } else {
    await prisma.approval.update({ where: { id: a.id }, data: { status: decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedById: userId, decidedAt: clock.now(), note, pendingKey: null } });
    const job = JOB_FOR[a.type];
    if (job && a.entityType === "Package") {
      if (decision === "APPROVE") {
        await wake(job, a.entityId);
      } else {
        await prisma.package.updateMany({
          where: { id: a.entityId, labelState: { in: ["NONE", "FAILED"] } },
          data: { status: "EXCEPTION", exceptionReason: `Owner rejected: ${a.summary}${note ? ` — ${note}` : ""}` },
        });
        await notify({ type: "approval.rejected", severity: "WARNING", title: "Package held after rejected approval", body: `${a.summary}. Resolve the package from Shipping (re-queue or cancel in TikTok).`, entityType: "Package", entityId: a.entityId, audience: ["OWNER", "MANAGER"] });
      }
    }
  }
  await audit({ actorUserId: userId, action: `approval.${decision.toLowerCase()}`, entityType: a.entityType, entityId: a.entityId, metadata: { approvalId: a.id, type: a.type, amountCents: a.amountCents, note } });
}

/** Return an EXCEPTION package (no purchased label) to the label queue after a human resolved the issue. */
export async function requeuePackage(packageId: string, userId: string) {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId } });
  if (pkg.status !== "EXCEPTION") throw new PermanentError("Only packages in EXCEPTION can be re-queued");
  if (pkg.labelState === "PURCHASED" || pkg.labelState === "IN_FLIGHT") throw new PermanentError("A label exists or is in flight for this package; resolve it in TikTok instead of re-queueing");
  if (pkg.labelState === "NEEDS_VERIFICATION") {
    await enqueue("label.verify", { packageId }, { idempotencyKey: `label.verify:${packageId}` });
  } else {
    await prisma.package.update({ where: { id: packageId }, data: { status: "FINALIZED", exceptionReason: null } });
    await enqueue("label.purchase", { packageId }, { idempotencyKey: `label.purchase:${packageId}`, priority: 50 });
  }
  await audit({ actorUserId: userId, action: "package.requeued", entityType: "Package", entityId: packageId });
}
