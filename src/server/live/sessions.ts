import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { PermanentError } from "@/lib/errors";
import { onLiveSessionEnded } from "../fulfillment/consolidation";
import { enqueue } from "../jobs/queue";
import { sumCents } from "@/lib/money";

export async function startLiveSession(userId: string, input: { title: string; hostUserId?: string | null }) {
  const active = await prisma.liveSession.findFirst({ where: { status: "LIVE" } });
  if (active) throw new PermanentError(`"${active.title}" is already live. End it first.`);
  const s = await prisma.liveSession.create({ data: { title: input.title.slice(0, 120), hostUserId: input.hostUserId ?? userId, status: "LIVE", startedAt: clock.now() } });
  await audit({ actorUserId: userId, action: "live.started", entityType: "LiveSession", entityId: s.id });
  return s;
}

export async function endLiveSession(userId: string | null, id: string) {
  const s = await prisma.liveSession.update({ where: { id }, data: { status: "ENDED", endedAt: clock.now() } });
  const pkgs = await onLiveSessionEnded(id);
  await enqueue("fulfillment.evaluate", {}, { idempotencyKey: "fulfillment.evaluate", delayMs: 0 });
  await audit({ actorUserId: userId, action: "live.ended", entityType: "LiveSession", entityId: id, metadata: { openPackagesScheduled: pkgs } });
  return s;
}

/**
 * LIVE metrics come only from authorized data: BidOnIce orders that TikTok delivered via the
 * official API during the session window. Viewer counts and bidding activity have no authorized
 * source in this integration and are reported as unavailable — never simulated.
 */
export async function liveMetrics(sessionId: string) {
  const session = await prisma.liveSession.findUniqueOrThrow({ where: { id: sessionId }, include: { host: { select: { name: true } } } });
  const orders = await prisma.order.findMany({ where: { liveSessionId: sessionId }, include: { lines: true } });
  const valid = orders.filter((o) => !["CANCELLED", "AWAITING_PAYMENT"].includes(o.internalStatus));
  const lines = valid.flatMap((o) => o.lines.filter((l) => l.status === "ACTIVE"));
  const revenue = sumCents(lines.map((l) => l.originalPriceCents - l.sellerDiscountCents));
  const cost = sumCents(lines.map((l) => l.unitCostCents * l.quantity));
  const pkgs = await prisma.package.findMany({ where: { liveSessionId: sessionId }, include: { _count: { select: { lines: true } } } });
  return {
    session,
    unitsSold: lines.reduce((a, l) => a + l.quantity, 0),
    orders: valid.length,
    cancelled: orders.filter((o) => o.internalStatus === "CANCELLED").length,
    unpaid: orders.filter((o) => o.internalStatus === "AWAITING_PAYMENT").length,
    totalSalesCents: revenue,
    avgSellingPriceCents: lines.length ? Math.round(revenue / lines.length) : 0,
    grossMarginCents: revenue - cost, // before fees/shipping; full estimate is in Finances
    awaitingFulfillment: valid.filter((o) => ["READY_TO_FULFILL", "IN_FULFILLMENT"].includes(o.internalStatus)).length,
    needsAttention: orders.filter((o) => o.internalStatus === "NEEDS_ATTENTION").length,
    consolidation: { openPackages: pkgs.filter((p) => p.status === "OPEN").length, multiItemPackages: pkgs.filter((p) => p._count.lines > 1).length },
    fulfillmentErrors: pkgs.filter((p) => ["EXCEPTION", "DELAYED"].includes(p.status)).length,
    unavailable: ["Viewer count", "Live bidding activity", "Product clicks / impressions"],
  };
}
