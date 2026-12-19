import { NextResponse } from "next/server";
import { prisma, Prisma } from "@/lib/db";
import { sha256Hex } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { log } from "@/lib/redact";
import { connectorContext, connectorFor } from "@/server/suppliers/connectors";
import { enqueue } from "@/server/jobs/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Webhooks from a supplier's own system (e.g. CJ order/logistics/stock events). The signature is
 * verified by the supplier's connector on the raw body; a verified event only triggers a fresh,
 * authoritative read (status poll / stock sync) — webhook contents are never trusted on their own.
 * Respond fast: CJ expects 200 within 3 seconds and does not retry.
 */
export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const raw = await req.text();
  if (raw.length > 200_000) return NextResponse.json({ ok: false }, { status: 413 });
  const supplier = await prisma.supplier.findUnique({ where: { slug } });
  const connector = supplier ? connectorFor(supplier) : null;
  if (!supplier || !connector?.verifyWebhook || !["SANDBOX", "ACTIVE"].includes(supplier.integrationStatus)) return NextResponse.json({ ok: false }, { status: 404 });
  if (!connector.verifyWebhook(connectorContext(supplier), raw, req.headers)) {
    await audit({ actorType: "SUPPLIER", action: "connector_webhook.signature_invalid", entityType: "Supplier", entityId: supplier.id });
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  try {
    await prisma.webhookEvent.create({ data: { source: `CONNECTOR:${slug}`, dedupeKey: sha256Hex(raw), eventType: "SUPPLIER_EVENT", payload: { bytes: raw.length } as Prisma.InputJsonValue } });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return NextResponse.json({ ok: true, duplicate: true });
    throw e;
  }
  try {
    await enqueue("supplier.connector.poll", {}, { idempotencyKey: "supplier.connector.poll", priority: 30 });
    if (supplier.stockFeedType === "CONNECTOR") await enqueue("supplier.stock.sync", { supplierId: supplier.id }, { idempotencyKey: `supplier.stock.sync:${supplier.id}`, priority: 30 });
  } catch (e) {
    log.error("connector_webhook.enqueue_failed", { slug, error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ ok: true });
}
