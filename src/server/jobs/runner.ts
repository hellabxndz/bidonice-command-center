import { randomUUID } from "node:crypto";
import { clock } from "@/lib/clock";
import { log } from "@/lib/redact";
import { claimJobs, completeJob, failJob, reclaimStaleJobs } from "./queue";
import { handlers } from "./handlers";

export type RunResult = { processed: number; succeeded: number; retried: number; parked: number; dead: number; reclaimed: number };

/**
 * Drains due jobs within a time budget. Invoked by Vercel Cron (/api/cron/jobs), right after
 * webhooks are accepted, and by the simulation/tests. Safe to run concurrently.
 */
export async function runJobs(opts: { maxJobs?: number; budgetMs?: number; batchSize?: number; types?: string[] } = {}): Promise<RunResult> {
  const workerId = `w-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const max = opts.maxJobs ?? 500;
  const budget = opts.budgetMs ?? 50_000;
  const r: RunResult = { processed: 0, succeeded: 0, retried: 0, parked: 0, dead: 0, reclaimed: await reclaimStaleJobs() };
  while (r.processed < max && Date.now() - started < budget) {
    const jobs = await claimJobs(workerId, Math.min(opts.batchSize ?? 10, max - r.processed), opts.types);
    if (jobs.length === 0) break;
    for (const job of jobs) {
      r.processed++;
      const handler = handlers[job.type];
      try {
        if (!handler) throw new Error(`No handler registered for job type ${job.type}`);
        await handler(job.payload as Record<string, unknown>, { jobId: job.id, attempt: job.attempts, now: clock.now() });
        await completeJob(job);
        r.succeeded++;
      } catch (err) {
        const outcome = await failJob(job, err);
        if (outcome === "retry") r.retried++;
        else if (outcome === "parked") r.parked++;
        else r.dead++;
        if (outcome !== "parked") log.warn("job.failed", { type: job.type, jobId: job.id, attempt: job.attempts, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return r;
}
