"use server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { formAction, zId } from "@/lib/actions";
import { ForbiddenError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session-core";
import { addFulfillmentEvidence, applySupplierAction, reportFulfillmentIssue, type SupplierActor } from "@/server/suppliers/dispatch";
import { storage } from "@/server/storage";
import { updateSupplierStock } from "@/server/inventory/dropship";

function actor(user: SessionUser): SupplierActor {
  if (!user.supplierId) throw new ForbiddenError("Portal account is not linked to a supplier");
  return { supplierId: user.supplierId, userId: user.id, via: "PORTAL" };
}

export const portalStatusAction = formAction("portal.access", z.object({ id: zId, action: z.enum(["ACKNOWLEDGE", "START_PACKING", "PACKED", "HANDED_OFF", "REJECT"]), note: z.string().max(300).optional() }), async (i, user) => {
  if (i.action === "REJECT" && (!i.note || i.note.length < 3)) throw new Error("Give a reason when rejecting an assignment.");
  await applySupplierAction(i.id, actor(user), i.action, i.note);
  return i.action === "HANDED_OFF" ? "Hand-off recorded. The package will show as shipped once the carrier scans it." : "Updated.";
}, { path: (i) => `/portal/assignments/${i.id}` });

export const portalIssueAction = formAction("portal.access", z.object({ id: zId, type: z.enum(["OUT_OF_STOCK", "DAMAGED", "WRONG_ITEM", "LABEL_PROBLEM", "OTHER"]), sku: z.string().max(64).optional(), description: z.string().min(5).max(1000) }), async (i, user) => {
  await reportFulfillmentIssue(i.id, actor(user), { type: i.type, sku: i.sku, description: i.description });
  return "Issue reported to BidOnIce. Do not ship until you hear back.";
}, { path: (i) => `/portal/assignments/${i.id}` });

const MAGIC: Array<[string, number[]]> = [["image/jpeg", [0xff, 0xd8, 0xff]], ["image/png", [0x89, 0x50, 0x4e, 0x47]], ["image/webp", [0x52, 0x49, 0x46, 0x46]]];

export const portalEvidenceAction = formAction("portal.access", z.object({ id: zId, kind: z.enum(["PHOTO", "SCAN", "NOTE"]), note: z.string().max(1000).optional(), file: z.any().optional() }), async (i, user) => {
  const a = actor(user);
  let storageKey: string | undefined;
  const f = i.file as File | undefined;
  if (f && typeof f === "object" && "arrayBuffer" in f && f.size > 0) {
    if (f.size > 5 * 1024 * 1024) throw new Error("File too large (max 5 MB).");
    const buf = Buffer.from(await f.arrayBuffer());
    const type = MAGIC.find(([, sig]) => sig.every((b, k) => buf[k] === b))?.[0];
    if (!type) throw new Error("Only JPEG, PNG or WebP images are accepted.");
    storageKey = `evidence/${a.supplierId}/${i.id}/${randomUUID()}`;
    await (await storage()).put(storageKey, buf, type);
  } else if (!i.note) {
    throw new Error("Attach a photo or write a note.");
  }
  await addFulfillmentEvidence(i.id, a, { kind: i.kind, storageKey, note: i.note });
  return "Evidence saved.";
}, { path: (i) => `/portal/assignments/${i.id}` });

export const portalStockAction = formAction("portal.access", z.object({ catalogItemId: zId, quantity: z.coerce.number().int().min(0).max(1_000_000) }), async (i, user) => {
  const a = actor(user);
  // Scoped to the partner's own supplier: another supplier's item is "not found".
  await updateSupplierStock({ catalogItemId: i.catalogItemId, supplierId: a.supplierId, quantity: i.quantity, actorUserId: user.id, via: "PORTAL" });
  return "Stock updated. Thank you — BidOnIce only sells what you report as available.";
}, { path: "/portal/stock" });
