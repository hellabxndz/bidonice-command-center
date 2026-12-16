"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { formAction, zId } from "@/lib/actions";
import { decideApproval, requeuePackage } from "@/server/automation/approvals";
import { decideCase } from "@/server/aftersales/sync";
import { sandboxCarrierScan } from "@/server/tiktok/sandbox";
import { syncPackageTracking } from "@/server/fulfillment/tracking";
import { enqueue } from "@/server/jobs/queue";

export const decideApprovalAction = formAction("approvals.decide", z.object({ id: zId, decision: z.enum(["APPROVE", "REJECT"]), note: z.string().max(500).optional() }), async (i, user) => {
  await decideApproval(i.id, user.id, user.role, i.decision, i.note);
  return i.decision === "APPROVE" ? "Approved. The action re-runs its safety checks before executing." : "Rejected.";
}, { path: "/shipping" });

export const decideCaseAction = formAction("aftersales.decide", z.object({ id: zId, decision: z.enum(["APPROVE", "REJECT"]), note: z.string().max(500).optional() }), async (i, user) => {
  await decideCase(i.id, user.id, user.role, i.decision, i.note);
  return "Decision recorded. Complete the matching step in TikTok Seller Center's after-sales flow.";
}, { path: "/shipping" });

export const requeueAction = formAction("fulfillment.monitor", z.object({ id: zId }), async (i, user) => {
  await requeuePackage(i.id, user.id);
  return "Package returned to the label queue.";
}, { path: "/shipping" });

export const verifyLabelAction = formAction("fulfillment.monitor", z.object({ id: zId }), async (i, user) => {
  await enqueue("label.verify", { packageId: i.id }, { idempotencyKey: `label.verify:${i.id}`, priority: 10 });
  await audit({ actorUserId: user.id, action: "label.verify_requested", entityType: "Package", entityId: i.id });
  return "Verification queued. No new label is purchased until TikTok confirms the original request did not succeed.";
}, { path: "/shipping" });

export const refreshTrackingAction = formAction("fulfillment.monitor", z.object({ id: zId }), async (i) => {
  await syncPackageTracking(i.id);
  return "Tracking refreshed.";
}, { path: "/shipping" });

/** DEMO helper: inject a carrier scan into the sandbox for a SIMULATED package only. */
export const simulateScanAction = formAction("fulfillment.monitor", z.object({ id: zId, status: z.enum(["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"]) }), async (i, user) => {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: i.id } });
  if (!pkg.isSimulated) throw new Error("Simulated scans are only allowed on simulated packages. Real packages move only on real carrier scans.");
  if (!pkg.tiktokPackageId) throw new Error("Package has no sandbox label yet.");
  await sandboxCarrierScan(pkg.tiktokPackageId, i.status); // sandbox keys packages by TikTok package id
  await syncPackageTracking(i.id);
  await audit({ actorUserId: user.id, action: "sandbox.carrier_scan", entityType: "Package", entityId: i.id, metadata: { status: i.status } });
  return `Simulated ${i.status.replace(/_/g, " ").toLowerCase()} scan applied (sandbox only).`;
}, { path: "/shipping" });
