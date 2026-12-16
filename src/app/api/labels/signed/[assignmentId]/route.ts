import { NextResponse } from "next/server";
import { clientIpHash } from "@/lib/auth/server";
import { ForbiddenError } from "@/lib/errors";
import { rateLimit } from "@/lib/rate-limit";
import { loadLabelBySignature } from "@/server/fulfillment/label-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Expiring HMAC-signed label link for API/webhook suppliers. Audited; invalid once the assignment is cancelled. */
export async function GET(req: Request, ctx: { params: Promise<{ assignmentId: string }> }) {
  const ip = await clientIpHash();
  if (!(await rateLimit(`label-link:${ip}`, 60, 60_000))) return NextResponse.json({ error: "rate limited" }, { status: 429 });
  const { assignmentId } = await ctx.params;
  const url = new URL(req.url);
  try {
    const obj = await loadLabelBySignature(assignmentId, Number(url.searchParams.get("exp")), url.searchParams.get("sig") ?? "", ip);
    return new NextResponse(new Uint8Array(obj.data), { headers: { "Content-Type": obj.contentType, "Content-Disposition": `inline; filename="label-${assignmentId.slice(-8)}.pdf"`, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" } });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "invalid or expired link" }, { status: 403 });
    return NextResponse.json({ error: "unavailable" }, { status: 410 });
  }
}
