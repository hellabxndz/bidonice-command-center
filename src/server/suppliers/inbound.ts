import { z } from "zod";
import { prisma, Prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { decrypt, sha256Hex, safeEqualHex } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import { signSupplierBody } from "./adapter";
import { applySupplierAction, reportFulfillmentIssue } from "./dispatch";
import { applyStockCounts } from "../inventory/dropship";

const Event = z.object({
  eventId: z.string().min(1).max(128),
  assignmentId: z.string().min(1).max(64).optional(),
  action: z.enum(["ACKNOWLEDGE", "START_PACKING", "PACKED", "HANDED_OFF", "REJECT", "ISSUE", "STOCK_UPDATE"]),
  // STOCK_UPDATE (dropship): the supplier's current sellable quantity per supplier SKU.
  stock: z.array(z.object({ supplierSku: z.string().min(1).max(64), quantity: z.number().int().min(0).max(1_000_000) })).max(500).optional(),
  note: z.string().max(300).optional(),
  issue: z.object({ type: z.enum(["OUT_OF_STOCK", "DAMAGED", "WRONG_ITEM", "LABEL_PROBLEM", "OTHER"]), sku: z.string().max(64).optional(), description: z.string().min(3).max(1000) }).optional(),
});

/**
 * Inbound supplier webhook (status updates from an approved supplier system).
 * Verifies HMAC over `${timestamp}.${body}` with the supplier's secret, rejects stale timestamps
 * (replay protection), de-duplicates by eventId, and applies the update with the same
 * supplier-isolation rules as the portal.
 */
export async function ingestSupplierWebhook(slug: string, rawBody: string, ts: string | null, sig: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const supplier = await prisma.supplier.findUnique({ where: { slug } });
  if (!supplier || !supplier.webhookSecretEnc || !["SANDBOX", "ACTIVE"].includes(supplier.integrationStatus)) return { status: 404, body: { ok: false } };
  const t = Number(ts);
  if (!ts || !sig || !Number.isFinite(t) || Math.abs(clock.ms() / 1000 - t) > 300) return { status: 401, body: { ok: false, error: "stale or missing signature" } };
  if (!safeEqualHex(signSupplierBody(decrypt(supplier.webhookSecretEnc), ts, rawBody), sig)) {
    await audit({ actorType: "SUPPLIER", action: "supplier_webhook.signature_invalid", entityType: "Supplier", entityId: supplier.id });
    return { status: 401, body: { ok: false, error: "invalid signature" } };
  }
  let ev: z.infer<typeof Event>;
  try {
    ev = Event.parse(JSON.parse(rawBody));
  } catch {
    return { status: 400, body: { ok: false, error: "invalid payload" } };
  }
  if (ev.action === "STOCK_UPDATE" ? !ev.stock?.length : !ev.assignmentId) return { status: 400, body: { ok: false, error: ev.action === "STOCK_UPDATE" ? "stock entries required" : "assignmentId required" } };
  const source = `SUPPLIER:${slug}`;
  try {
    await prisma.webhookEvent.create({ data: { source, dedupeKey: ev.eventId, eventType: ev.action, payload: { assignmentId: ev.assignmentId ?? null, action: ev.action, hash: sha256Hex(rawBody) } as Prisma.InputJsonValue } });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { status: 200, body: { ok: true, duplicate: true } };
    throw e;
  }
  const actor = { supplierId: supplier.id, via: "WEBHOOK" as const };
  try {
    let unknownSkus: string[] = [];
    if (ev.action === "STOCK_UPDATE") {
      // Scoped to this supplier's own catalog; unknown SKUs are reported back, not created.
      // A webhook may carry a partial list, so items it doesn't mention keep their counts.
      const counts = new Map<string, number>();
      for (const row of ev.stock!) counts.set(row.supplierSku.trim(), (counts.get(row.supplierSku.trim()) ?? 0) + row.quantity);
      unknownSkus = (await applyStockCounts(supplier.id, counts, { via: "WEBHOOK" })).unknown;
    } else if (ev.action === "ISSUE") {
      if (!ev.issue) throw new PermanentError("issue details required");
      await reportFulfillmentIssue(ev.assignmentId!, actor, ev.issue);
    } else {
      await applySupplierAction(ev.assignmentId!, actor, ev.action, ev.note);
    }
    await prisma.webhookEvent.updateMany({ where: { source, dedupeKey: ev.eventId }, data: { status: "PROCESSED", processedAt: clock.now() } });
    return { status: 200, body: unknownSkus.length ? { ok: true, unknownSkus } : { ok: true } };
  } catch (e) {
    if (!(e instanceof ForbiddenError) && !(e instanceof PermanentError)) {
      // Transient failure: forget the event so the supplier's retry is processed.
      await prisma.webhookEvent.deleteMany({ where: { source, dedupeKey: ev.eventId } });
      throw e;
    }
    await prisma.webhookEvent.updateMany({ where: { source, dedupeKey: ev.eventId }, data: { status: "FAILED", error: e.message.slice(0, 300) } });
    if (e instanceof ForbiddenError) return { status: 404, body: { ok: false, error: "assignment not found" } };
    return { status: 409, body: { ok: false, error: e.message } };
  }
}
