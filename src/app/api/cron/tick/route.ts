import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { safeEqualHex } from "@/lib/crypto";
import { log } from "@/lib/redact";
import { scheduleTick } from "@/server/jobs/schedule";
import { runJobs } from "@/server/jobs/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Called every minute by Vercel Cron (Authorization: Bearer CRON_SECRET). Drives the durable job queue. */
async function handle(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  if (!safeEqualHex(auth, `Bearer ${env().CRON_SECRET}`)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const scheduled = await scheduleTick();
  const result = await runJobs({ budgetMs: 50_000 });
  log.info("cron.tick", { scheduled: scheduled.length, ...result });
  return NextResponse.json({ ok: true, scheduled: scheduled.length, ...result });
}
export const GET = handle;
export const POST = handle;
