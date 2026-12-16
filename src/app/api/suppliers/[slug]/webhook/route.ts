import { NextResponse } from "next/server";
import { log } from "@/lib/redact";
import { ingestSupplierWebhook } from "@/server/suppliers/inbound";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const raw = await req.text();
  if (raw.length > 100_000) return NextResponse.json({ ok: false, error: "too large" }, { status: 413 });
  try {
    const r = await ingestSupplierWebhook(slug, raw, req.headers.get("x-bidonice-timestamp"), req.headers.get("x-bidonice-signature"));
    return NextResponse.json(r.body, { status: r.status });
  } catch (e) {
    log.error("webhook.supplier.failed", { slug, error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
