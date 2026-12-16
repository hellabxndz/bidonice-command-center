import { prisma, type Db } from "@/lib/db";
import { clock, DAY, HOUR } from "@/lib/clock";
import { ParkedError } from "@/lib/errors";
import { getSettings } from "./settings";
import { isAutopilotReady } from "./readiness";
import type { ApprovalType } from "@/generated/prisma/enums";
import { notify } from "../notifications/notify";

export type ExternalActionKind =
  | "LABEL_PURCHASE"
  | "SUPPLIER_DISPATCH"
  | "TIKTOK_PACKAGE_COMBINE"
  | "TIKTOK_INVENTORY_PUSH"
  | "PURCHASE_ORDER"
  | "REFUND"
  | "REPLACEMENT";

/** Actions stopped by the emergency pause. Inbound processing (webhooks, sync) keeps running. */
const PAUSABLE: ExternalActionKind[] = ["LABEL_PURCHASE", "SUPPLIER_DISPATCH", "TIKTOK_PACKAGE_COMBINE"];
/** Never automatic, even in AUTOPILOT. */
const ALWAYS_OWNER: ExternalActionKind[] = ["REFUND", "REPLACEMENT"];

const APPROVAL_TYPE: Record<ExternalActionKind, ApprovalType | null> = {
  LABEL_PURCHASE: "LABEL_PURCHASE",
  SUPPLIER_DISPATCH: "FULFILLMENT_RELEASE",
  TIKTOK_PACKAGE_COMBINE: null, // covered by the label approval for the package
  TIKTOK_INVENTORY_PUSH: null,
  PURCHASE_ORDER: "PURCHASE_ORDER",
  REFUND: "REFUND",
  REPLACEMENT: "REPLACEMENT",
};

export type ActionRequest = {
  kind: ExternalActionKind;
  entityType: string;
  entityId: string;
  amountCents?: number;
  summary: string;
  /** If any of these approvals exist (APPROVED or CONSUMED) for the entity, the action is covered. */
  coveredBy?: ApprovalType[];
};

export type ActionDecision = { simulated: boolean; mode: "DEMO" | "APPROVAL" | "AUTOPILOT"; viaApproval: boolean };

/**
 * Central gate for every action with real-world side effects (money, shipments, TikTok writes).
 * Throws ParkedError when the action must wait (paused / awaiting approval); the job runner
 * reschedules parked jobs without consuming retry attempts, so nothing is lost.
 */
export async function authorizeExternalAction(req: ActionRequest): Promise<ActionDecision> {
  const s = await getSettings();
  if (s.paused && PAUSABLE.includes(req.kind)) {
    throw new ParkedError(`Automation paused: ${s.pauseReason ?? "emergency pause"}`, 2 * 60_000);
  }
  if (s.mode === "DEMO") return { simulated: true, mode: "DEMO", viaApproval: false };

  const approvalType = APPROVAL_TYPE[req.kind];
  const approved = await findUsableApproval(req, approvalType);
  if (approved) return { simulated: false, mode: s.mode, viaApproval: true };

  if (s.mode === "AUTOPILOT" && !ALWAYS_OWNER.includes(req.kind)) {
    const withinLimits = (await isAutopilotReady()) && (await withinAutopilotLimits(req, s));
    if (withinLimits) return { simulated: false, mode: "AUTOPILOT", viaApproval: false };
  }
  if (!approvalType) {
    // Non-monetary, reversible TikTok writes (combine / inventory sync) run in APPROVAL and
    // AUTOPILOT modes; they are still stopped by the emergency pause above.
    return { simulated: false, mode: s.mode, viaApproval: false };
  }
  await requestApproval(approvalType, req);
  throw new ParkedError(`Awaiting owner approval: ${req.summary}`, 10 * 60_000);
}

async function findUsableApproval(req: ActionRequest, type: ApprovalType | null) {
  const types = [...(type ? [type] : []), ...(req.coveredBy ?? [])];
  if (types.length === 0) return null;
  return prisma.approval.findFirst({
    where: { entityId: req.entityId, type: { in: types }, status: { in: ["APPROVED", "CONSUMED"] } },
  });
}

export async function requestApproval(type: ApprovalType, req: Pick<ActionRequest, "entityType" | "entityId" | "amountCents" | "summary">, db: Db = prisma) {
  const pendingKey = `${type}:${req.entityId}`;
  const created = await db.approval.createMany({
    data: [{ type, entityType: req.entityType, entityId: req.entityId, amountCents: req.amountCents, summary: req.summary, pendingKey }],
    skipDuplicates: true,
  });
  if (created.count > 0) {
    await notify({
      type: "approval.requested",
      severity: "INFO",
      title: "Approval needed",
      body: req.summary,
      entityType: req.entityType,
      entityId: req.entityId,
      audience: ["OWNER"],
    }, db);
  }
}

export async function markApprovalConsumed(type: ApprovalType, entityId: string, db: Db = prisma) {
  await db.approval.updateMany({ where: { type, entityId, status: "APPROVED" }, data: { status: "CONSUMED" } });
}

async function withinAutopilotLimits(req: ActionRequest, s: Awaited<ReturnType<typeof getSettings>>): Promise<boolean> {
  const now = clock.ms();
  if (req.kind === "LABEL_PURCHASE") {
    const amount = req.amountCents ?? Number.MAX_SAFE_INTEGER;
    if (amount > s.maxLabelCostPerPackageCents) return false;
    const spent = await prisma.package.aggregate({
      _sum: { labelCostCents: true },
      where: { isSimulated: false, labelState: "PURCHASED", labelPurchasedAt: { gte: new Date(now - DAY) } },
    });
    if ((spent._sum.labelCostCents ?? 0) + amount > s.maxDailyLabelSpendCents) return false;
    const lastHour = await prisma.package.count({ where: { isSimulated: false, labelPurchasedAt: { gte: new Date(now - HOUR) } } });
    return lastHour < s.maxPackagesPerHour;
  }
  if (req.kind === "SUPPLIER_DISPATCH") {
    const lastHour = await prisma.fulfillmentAssignment.count({ where: { isSimulated: false, sentAt: { gte: new Date(now - HOUR) } } });
    return lastHour < s.maxPackagesPerHour;
  }
  if (req.kind === "PURCHASE_ORDER") {
    const monthStart = new Date(clock.now().getFullYear(), clock.now().getMonth(), 1);
    const spent = await prisma.purchaseOrder.aggregate({
      _sum: { totalCents: true },
      where: { status: { in: ["APPROVED", "SENT", "PARTIALLY_RECEIVED", "RECEIVED"] }, approvedAt: { gte: monthStart }, approvedById: null },
    });
    return (spent._sum.totalCents ?? 0) + (req.amountCents ?? 0) <= s.restockBudgetCents;
  }
  return req.kind === "TIKTOK_PACKAGE_COMBINE";
}
