import { prisma } from "@/lib/db";
import { clock, MINUTE, HOUR } from "@/lib/clock";
import { enqueue } from "./queue";

/**
 * Periodic work, driven by the cron tick (/api/cron/tick, every minute on Vercel Pro).
 * Each entry runs at most once per interval; concurrent ticks are de-duplicated by job keys.
 */
const PERIODIC: Array<{ type: string; everyMs: number; priority?: number; atUtcHour?: number }> = [
  { type: "fulfillment.evaluate", everyMs: 2 * MINUTE, priority: 60 },
  { type: "orders.reconcile", everyMs: 15 * MINUTE, priority: 70 },
  { type: "supplier.timeouts", everyMs: 15 * MINUTE },
  { type: "tracking.sweep", everyMs: 30 * MINUTE, priority: 150 },
  { type: "aftersales.sync", everyMs: 30 * MINUTE },
  { type: "aftersales.stale", everyMs: HOUR },
  { type: "tokens.maintenance", everyMs: HOUR },
  { type: "tiktok.inventory.push", everyMs: 30 * MINUTE, priority: 160 },
  { type: "dropship.stale", everyMs: 15 * MINUTE, priority: 120 },
  { type: "supplier.stock.due", everyMs: MINUTE, priority: 40 },
  { type: "pricing.check", everyMs: 24 * HOUR, priority: 220 },
  { type: "supplier.connector.poll", everyMs: 10 * MINUTE, priority: 60 },
  { type: "supplier.connector.costs", everyMs: 24 * HOUR, priority: 230 },
  { type: "finance.sync", everyMs: 6 * HOUR, priority: 180 },
  { type: "maintenance.retention", everyMs: 24 * HOUR, priority: 250 },
  { type: "notifications.daily", everyMs: 24 * HOUR, priority: 200, atUtcHour: 13 },
];

export async function scheduleTick() {
  const now = clock.ms();
  const enqueued: string[] = [];
  for (const p of PERIODIC) {
    if (p.atUtcHour !== undefined && new Date(now).getUTCHours() !== p.atUtcHour) continue;
    const since = new Date(now - p.everyMs);
    const recent = await prisma.job.findFirst({ where: { type: p.type, createdAt: { gte: since } }, select: { id: true } });
    if (recent) continue;
    if (await enqueue(p.type, {}, { idempotencyKey: `periodic:${p.type}`, priority: p.priority ?? 100 })) enqueued.push(p.type);
  }
  return enqueued;
}
