import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/lib/audit";
import { getCurrentUser } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { signedLabelUrl } from "@/server/suppliers/label-links";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function csvCell(v: unknown) {
  const s = v == null ? "" : String(v);
  // Quote, escape quotes, and neutralize spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Integration method D: bulk order file for a supplier. Contains only that supplier's open
 * assignments — SKUs, quantities, ship-by and a short-lived label link. No prices, no buyer data.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ supplierId: string }> }) {
  const user = await getCurrentUser();
  const { supplierId } = await ctx.params;
  const allowed = user && (can(user.role, "fulfillment.monitor") || (user.role === "FULFILLMENT_PARTNER" && user.supplierId === supplierId));
  if (!user || !allowed) return NextResponse.json({ error: "not found" }, { status: 404 });
  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
  if (!supplier) return NextResponse.json({ error: "not found" }, { status: 404 });
  const rows = await prisma.fulfillmentAssignment.findMany({
    where: { supplierId, status: { in: ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"] } },
    include: { package: { include: { lines: { where: { status: "ACTIVE" }, include: { variant: { include: { supplierCatalogItem: true } } } } } } },
    orderBy: { createdAt: "asc" },
  });
  const out = [["assignment_id", "package_ref", "ship_by", "sku", "supplier_sku", "item", "quantity", "carrier", "tracking_number", "label_url", "label_url_expires", "simulated"].join(",")];
  for (const a of rows) {
    const canLabel = a.package.labelStorageKey && (a.package.isSimulated || supplier.approvedForCustomerData);
    const link = canLabel ? signedLabelUrl(env().APP_URL, a.id, 24 * 3600_000) : null;
    for (const l of a.package.lines) {
      out.push([a.id, a.packageId, a.package.shipByDeadline?.toISOString(), l.variant?.sku ?? l.sku, l.variant?.supplierCatalogItem?.supplierSku, l.variant?.title ?? l.productName, l.quantity, a.package.shippingProvider, a.package.trackingNumber, link?.url, link?.expiresAt.toISOString(), a.package.isSimulated].map(csvCell).join(","));
    }
  }
  await audit({ actorUserId: user.id, action: "supplier.file_export", entityType: "Supplier", entityId: supplierId, metadata: { assignments: rows.length } });
  return new NextResponse(out.join("\r\n") + "\r\n", { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="bidonice-${supplier.slug}-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "private, no-store" } });
}
