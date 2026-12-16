import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { storage } from "@/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Fulfillment evidence images: staff, or the supplier that uploaded them. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await ctx.params;
  const ev = await prisma.fulfillmentEvidence.findUnique({ where: { id }, include: { assignment: { select: { supplierId: true } } } });
  const allowed = user && ev && (can(user.role, "fulfillment.monitor") || (user.role === "FULFILLMENT_PARTNER" && user.supplierId === ev.assignment.supplierId));
  if (!allowed || !ev?.storageKey) return NextResponse.json({ error: "not found" }, { status: 404 });
  const obj = await (await storage()).get(ev.storageKey);
  if (!obj) return NextResponse.json({ error: "gone" }, { status: 410 });
  return new NextResponse(new Uint8Array(obj.data), { headers: { "Content-Type": obj.contentType, "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'" } });
}
