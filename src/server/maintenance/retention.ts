import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { getSettings } from "../automation/settings";
import { storage } from "../storage";

/**
 * Data retention: customer PII and shipping labels are kept only as long as needed for
 * fulfillment, after-sales and disputes, then deleted. Financial records are kept (no PII).
 */
export async function runRetention() {
  const s = await getSettings();
  const piiCutoff = new Date(clock.ms() - s.piiRetentionDays * DAY);
  const pii = await prisma.order.updateMany({
    where: { recipientEnc: { not: null }, OR: [{ internalStatus: { in: ["DELIVERED", "COMPLETED", "CANCELLED"] }, updatedAt: { lt: piiCutoff } }, { createdAt: { lt: new Date(clock.ms() - 365 * DAY) } }] },
    data: { recipientEnc: null },
  });
  const labelCutoff = new Date(clock.ms() - s.labelRetentionDays * DAY);
  const pkgs = await prisma.package.findMany({ where: { labelStorageKey: { not: null }, OR: [{ deliveredAt: { lt: labelCutoff } }, { status: "CANCELLED", updatedAt: { lt: labelCutoff } }] }, select: { id: true, labelStorageKey: true } });
  const store = await storage();
  for (const p of pkgs) {
    await store.delete(p.labelStorageKey!);
    await prisma.package.update({ where: { id: p.id }, data: { labelStorageKey: null } });
  }
  const hooks = await prisma.webhookEvent.deleteMany({ where: { receivedAt: { lt: new Date(clock.ms() - s.webhookRetentionDays * DAY) }, status: { in: ["PROCESSED", "IGNORED"] } } });
  const sessions = await prisma.session.deleteMany({ where: { expiresAt: { lt: clock.now() } } });
  const jobs = await prisma.job.deleteMany({ where: { status: "SUCCEEDED", completedAt: { lt: new Date(clock.ms() - 14 * DAY) } } });
  const buckets = await prisma.rateLimitBucket.deleteMany({ where: { windowStart: { lt: new Date(clock.ms() - DAY) } } });
  const result = { piiPurged: pii.count, labelsDeleted: pkgs.length, webhooksDeleted: hooks.count, sessionsDeleted: sessions.count, jobsDeleted: jobs.count, rateBuckets: buckets.count };
  await audit({ action: "retention.run", metadata: result });
  return result;
}

/** Deletes a specific customer's data on request (e.g. a TikTok data deletion request). */
export async function deleteCustomerData(tiktokOrderId: string, actorUserId: string) {
  const order = await prisma.order.findUniqueOrThrow({ where: { tiktokOrderId } });
  await prisma.order.update({ where: { id: order.id }, data: { recipientEnc: null, recipientRegion: null } });
  await audit({ actorUserId, action: "privacy.customer_data_deleted", entityType: "Order", entityId: order.id });
}
