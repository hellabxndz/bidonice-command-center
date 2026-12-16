import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { log } from "@/lib/redact";
import { ingestTikTokWebhook } from "@/server/webhooks/tiktok";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * TikTok Shop webhook receiver. Verifies the signature over the raw body, de-duplicates and
 * persists the event, enqueues processing and acknowledges quickly. Processing happens in the
 * durable job queue, so a slow downstream never causes TikTok to retry-storm us.
 */
export async function POST(req: Request) {
  const e = env();
  if (!e.TIKTOK_APP_KEY || !e.TIKTOK_APP_SECRET) return NextResponse.json({ ok: false, error: "not configured" }, { status: 503 });
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > 1_000_000) return NextResponse.json({ ok: false, error: "too large" }, { status: 413 });
  const raw = await req.text();
  if (raw.length > 1_000_000) return NextResponse.json({ ok: false, error: "too large" }, { status: 413 });
  try {
    const r = await ingestTikTokWebhook(raw, req.headers.get("authorization"), { appKey: e.TIKTOK_APP_KEY, appSecret: e.TIKTOK_APP_SECRET });
    return NextResponse.json(r.body, { status: r.status });
  } catch (err) {
    log.error("webhook.tiktok.failed", { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ ok: false }, { status: 500 }); // TikTok will retry; dedupe makes that safe
  }
}
