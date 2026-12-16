import { prisma, type Db, Prisma } from "@/lib/db";
import { clock, MINUTE, HOUR } from "@/lib/clock";
import { ParkedError, PermanentError, RateLimitedError, RetryableError } from "@/lib/errors";
import { log } from "@/lib/redact";
import type { Job } from "@/generated/prisma/client";

export type EnqueueOptions = {
  runAt?: Date;
  delayMs?: number;
  priority?: number;
  maxAttempts?: number;
  /** While a job with this key is PENDING, enqueuing again is a no-op (coalescing). */
  idempotencyKey?: string;
};

export async function enqueue(type: string, payload: Record<string, unknown>, opts: EnqueueOptions = {}, db: Db = prisma) {
  const runAt = opts.runAt ?? new Date(clock.ms() + (opts.delayMs ?? 0));
  const res = await db.job.createMany({
    data: [{
      type,
      payload: payload as Prisma.InputJsonValue,
      runAt,
      priority: opts.priority ?? 100,
      maxAttempts: opts.maxAttempts ?? 10,
      idempotencyKey: opts.idempotencyKey,
      createdAt: clock.now(),
    }],
    skipDuplicates: true,
  });
  return res.count > 0;
}

/** Exponential backoff with full jitter: 30s, 60s, 2m, 4m ... capped at 1h. */
export function backoffMs(attempt: number, rand = Math.random): number {
  const base = Math.min(HOUR, 30_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(base / 2 + rand() * (base / 2));
}

/**
 * Atomically claims due jobs. SKIP LOCKED lets many workers run concurrently without
 * double-processing. The idempotency key is released on claim so that a new event that
 * arrives while this job runs can enqueue a follow-up job instead of being lost.
 */
export async function claimJobs(workerId: string, limit: number, types?: string[]): Promise<Job[]> {
  const now = clock.now();
  const typeFilter = types?.length ? Prisma.sql`AND "type" IN (${Prisma.join(types)})` : Prisma.empty;
  return prisma.$queryRaw<Job[]>`
    UPDATE "Job" SET "status" = 'RUNNING', "lockedAt" = ${now}, "lockedBy" = ${workerId},
      "attempts" = "attempts" + 1, "idempotencyKey" = NULL
    WHERE "id" IN (
      SELECT "id" FROM "Job"
      WHERE "status" = 'PENDING' AND "runAt" <= ${now} ${typeFilter}
      ORDER BY "priority" ASC, "runAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *`;
}

export async function completeJob(job: Job) {
  await prisma.job.update({ where: { id: job.id }, data: { status: "SUCCEEDED", completedAt: clock.now(), lockedAt: null, lockedBy: null, lastError: null } });
}

export async function failJob(job: Job, err: unknown): Promise<"parked" | "retry" | "dead"> {
  const message = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 1000);
  if (err instanceof ParkedError) {
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "PENDING", attempts: { decrement: 1 }, runAt: new Date(clock.ms() + err.resumeAfterMs), lockedAt: null, lockedBy: null, lastError: `PARKED: ${err.message}` },
    });
    return "parked";
  }
  if (err instanceof RateLimitedError) {
    // Flow control: the request was definitely not processed. Wait and retry without
    // consuming an attempt (repeated limits are visible in lastError on the Jobs page).
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "PENDING", attempts: { decrement: 1 }, runAt: new Date(clock.ms() + (err.retryAfterMs ?? 60_000)), lockedAt: null, lockedBy: null, lastError: message },
    });
    return "retry";
  }
  const permanent = err instanceof PermanentError;
  if (permanent || job.attempts >= job.maxAttempts) {
    await prisma.job.update({ where: { id: job.id }, data: { status: "DEAD", completedAt: clock.now(), lockedAt: null, lockedBy: null, lastError: message } });
    const { notify } = await import("../notifications/notify");
    await notify({
      type: "job.dead",
      severity: "CRITICAL",
      title: `Background job failed: ${job.type}`,
      body: `Moved to dead-letter queue after ${job.attempts} attempt(s). ${message}`,
      entityType: "Job",
      entityId: job.id,
      audience: ["OWNER", "MANAGER"],
      dedupeKey: `job.dead:${job.id}`,
    });
    log.error("job.dead", { jobId: job.id, type: job.type, error: message });
    return "dead";
  }
  const delay = err instanceof RetryableError && err.retryAfterMs ? err.retryAfterMs : backoffMs(job.attempts);
  await prisma.job.update({
    where: { id: job.id },
    data: { status: "PENDING", runAt: new Date(clock.ms() + delay), lockedAt: null, lockedBy: null, lastError: message },
  });
  return "retry";
}

/** Crash recovery: jobs stuck RUNNING (worker died / function timeout) go back to PENDING. */
export async function reclaimStaleJobs(staleAfterMs = 10 * MINUTE): Promise<number> {
  const cutoff = new Date(clock.ms() - staleAfterMs);
  const res = await prisma.job.updateMany({
    where: { status: "RUNNING", lockedAt: { lt: cutoff } },
    data: { status: "PENDING", lockedAt: null, lockedBy: null, runAt: clock.now(), lastError: "Reclaimed after stale lock (worker crash or timeout)" },
  });
  return res.count;
}

/** Replay a dead-lettered job (operator action from the Settings > Jobs page). */
export async function retryDeadJob(jobId: string) {
  await prisma.job.updateMany({ where: { id: jobId, status: "DEAD" }, data: { status: "PENDING", attempts: 0, runAt: clock.now(), completedAt: null } });
}
