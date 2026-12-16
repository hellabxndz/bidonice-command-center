import { z } from "zod";
import { prisma, Prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { decrypt, sha256Hex, safeEqualHex } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import { signSupplierBody } from "./adapter";
import { applySupplierAction, reportFulfillmentIssue } from "./dispatch";

const Event = z.object({
  eventId: z.string().min(1).max(128),
  assignmentId: z.string().min(1).max(64),
  action: z.enum(["ACKNOWLEDGE", "START_PACKING", "PACKED", "HANDED_OFF", "REJECT", "ISSUE"]),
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
  const source = `SUPPLIER:${slug}`;
  try {
    await prisma.webhookEvent.create({ data: { source, dedupeKey: ev.eventId, eventType: ev.action, payload: { assignmentId: ev.assignmentId, action: ev.action, hash: sha256Hex(rawBody) } as Prisma.InputJsonValue } });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { status: 200, body: { ok: true, duplicate: true } };
    throw e;
  }
  const actor = { supplierId: supplier.id, via: "WEBHOOK" as const };
  try {
    if (ev.action === "ISSUE") {
      if (!ev.issue) throw new PermanentError("issue details required");
      await reportFulfillmentIssue(ev.assignmentId, actor, ev.issue);
    } else {
      await applySupplierAction(ev.assignmentId, actor, ev.action, ev.note);
    }
    await prisma.webhookEvent.updateMany({ where: { source, dedupeKey: ev.eventId }, data: { status: "PROCESSED", processedAt: clock.now() } });
    return { status: 200, body: { ok: true } };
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
