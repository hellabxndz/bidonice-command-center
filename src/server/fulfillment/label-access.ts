import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session-core";
import { can } from "@/lib/auth/rbac";
import { storage } from "../storage";
import { verifyLabelSig } from "../suppliers/label-links";

const SUPPLIER_VISIBLE = ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED", "HANDED_OFF"];

/**
 * Shipping labels contain the buyer's name and address. Access rules:
 *  - OWNER / MANAGER: any purchased label (audited).
 *  - FULFILLMENT_PARTNER: only packages assigned to their own supplier, only while the assignment
 *    is active, and only if the supplier is approved to receive customer data (or the package is simulated).
 * Unknown and foreign packages produce the same error to avoid leaking existence.
 */
export async function loadLabelForUser(packageId: string, user: SessionUser, ipHash?: string) {
  if (!can(user.role, "labels.download")) throw new ForbiddenError("Not allowed");
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, include: { assignment: true, supplier: true } });
  if (!pkg || !pkg.labelStorageKey || pkg.labelState !== "PURCHASED") throw new ForbiddenError("Label not available");
  if (user.role === "FULFILLMENT_PARTNER") {
    if (!user.supplierId || pkg.supplierId !== user.supplierId) throw new ForbiddenError("Label not available");
    if (!pkg.assignment || !SUPPLIER_VISIBLE.includes(pkg.assignment.status)) throw new ForbiddenError("Label not available");
    if (!pkg.isSimulated && !pkg.supplier.approvedForCustomerData) throw new ForbiddenError("Label not available");
  }
  return readLabel(pkg.id, pkg.labelStorageKey, { actorUserId: user.id, via: user.role === "FULFILLMENT_PARTNER" ? "PORTAL" : "STAFF", ipHash });
}

/** Signed, expiring link given to API/webhook suppliers. */
export async function loadLabelBySignature(assignmentId: string, exp: number, sig: string, ipHash?: string) {
  if (!verifyLabelSig(assignmentId, exp, sig)) throw new ForbiddenError("Link invalid or expired");
  const a = await prisma.fulfillmentAssignment.findUnique({ where: { id: assignmentId }, include: { package: true, supplier: true } });
  if (!a || !SUPPLIER_VISIBLE.includes(a.status) || !a.package.labelStorageKey) throw new ForbiddenError("Link invalid or expired");
  if (!a.package.isSimulated && !a.supplier.approvedForCustomerData) throw new ForbiddenError("Link invalid or expired");
  return readLabel(a.packageId, a.package.labelStorageKey, { actorUserId: null, via: `SIGNED_LINK:${a.supplier.slug}`, ipHash });
}

async function readLabel(packageId: string, key: string, who: { actorUserId: string | null; via: string; ipHash?: string }) {
  const obj = await (await storage()).get(key);
  if (!obj) throw new PermanentError("Label file missing (it may have been removed by the retention policy)");
  await audit({ actorUserId: who.actorUserId, actorType: who.actorUserId ? "USER" : "SUPPLIER", action: "label.downloaded", entityType: "Package", entityId: packageId, metadata: { via: who.via }, ipHash: who.ipHash });
  return obj;
}
