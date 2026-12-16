import { NextResponse } from "next/server";
import { getCurrentUser, clientIpHash } from "@/lib/auth/server";
import { ForbiddenError } from "@/lib/errors";
import { loadLabelForUser } from "@/server/fulfillment/label-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Authenticated, supplier-scoped, audited label download. Never cached. */
export async function GET(_req: Request, ctx: { params: Promise<{ packageId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { packageId } = await ctx.params;
  try {
    const obj = await loadLabelForUser(packageId, user, await clientIpHash());
    return new NextResponse(new Uint8Array(obj.data), { headers: { "Content-Type": obj.contentType, "Content-Disposition": `inline; filename="label-${packageId.slice(-8)}.pdf"`, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" } });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ error: e instanceof Error ? e.message : "error" }, { status: 410 });
  }
}
