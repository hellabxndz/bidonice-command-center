import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { notify } from "../notifications/notify";
import { storage } from "../storage";
import { enqueue } from "../jobs/queue";
import { connectorContext, connectorFor } from "./connectors";
import { applySupplierAction, reportFulfillmentIssue, type SupplierAction } from "./dispatch";

const OPEN = ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"] as const;
const STEPS: Record<string, SupplierAction[]> = { SENT: ["ACKNOWLEDGE", "PACKED", "HANDED_OFF"], ACKNOWLEDGED: ["PACKED", "HANDED_OFF"], PACKING: ["PACKED", "HANDED_OFF"], PACKED: ["HANDED_OFF"] };

/**
 * Scheduled (every 10 min) and on verified supplier webhooks: reads the status of orders submitted
 * through a supplier connector and moves the assignment forward. "Shipped" at the supplier means
 * handed off — the package only counts as in transit after TikTok's carrier scan.
 */
export async function pollConnectorOrders(limit = 50) {
  const open = await prisma.fulfillmentAssignment.findMany({
    where: { status: { in: [...OPEN] }, isSimulated: false, externalRef: { not: null }, supplier: { connectorKey: { not: "generic" } } },
    include: { supplier: true, package: true },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  let changed = 0;
  for (const a of open) {
    const connector = connectorFor(a.supplier);
    if (!connector.getOrderStatus) continue;
    const ctx = connectorContext(a.supplier);
    const actor = { supplierId: a.supplierId, via: "WEBHOOK" as const };
    try {
      const st = await connector.getOrderStatus(ctx, a.externalRef!);
      if (st.phase === "AWAITING_PAYMENT") {
        await notify({ type: "supplier.payment_needed", severity: "WARNING", title: `Pay ${a.supplier.name} order to release a package`, body: `Supplier order ${a.externalRef} (package ${a.packageId}) is waiting for payment in your ${a.supplier.name} account. BidOnIce never pays suppliers automatically.`, entityType: "Package", entityId: a.packageId, dedupeKey: `pay:${a.id}`, audience: ["OWNER"] });
      } else if (st.phase === "PROCESSING" || st.phase === "SHIPPED") {
        // After payment the supplier's warehouse waits for our TikTok label (platform logistics).
        const uploaded = await prisma.auditLog.count({ where: { action: "connector.label_uploaded", entityId: a.id } });
        if (!uploaded && connector.transferLabel && a.package.labelStorageKey && a.package.trackingNumber) {
          const doc = await (await storage()).get(a.package.labelStorageKey);
          if (!doc) throw new Error("Stored TikTok label is missing");
          await connector.transferLabel(ctx, a.externalRef!, { pdf: doc.data, trackingNumber: a.package.trackingNumber, carrier: a.package.shippingProvider ?? "", orderNumber: `BOI-${a.id}` });
          await audit({ actorType: "SYSTEM", action: "connector.label_uploaded", entityType: "FulfillmentAssignment", entityId: a.id, metadata: { connector: connector.key } });
        }
        const steps = st.phase === "SHIPPED" ? STEPS[a.status] : a.status === "SENT" ? (["ACKNOWLEDGE"] as SupplierAction[]) : [];
        for (const step of steps) await applySupplierAction(a.id, actor, step, `${connector.label}: ${st.status}`);
        if (steps.length) changed++;
      } else if (st.phase === "CANCELLED") {
        await reportFulfillmentIssue(a.id, actor, { type: "OTHER", description: `${a.supplier.name} reports the order as ${st.status}. Decide whether to resubmit, switch supplier, or cancel in TikTok.` });
        changed++;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 300) : String(e);
      await notify({ type: "supplier.connector_error", severity: "WARNING", title: `${a.supplier.name} connector error`, body: `Package ${a.packageId}, supplier order ${a.externalRef}: ${msg}`, entityType: "Package", entityId: a.packageId, dedupeKey: `connector-err:${a.id}:${clock.now().toISOString().slice(0, 13)}`, audience: ["OWNER", "MANAGER"] });
    }
  }
  return { checked: open.length, changed };
}

/** Daily: refresh wholesale costs from connectors that can report them, then re-check minimum prices. */
export async function syncConnectorCosts(limitPerSupplier = 40) {
  const suppliers = await prisma.supplier.findMany({ where: { active: true, connectorKey: { not: "generic" }, integrationStatus: { in: ["SANDBOX", "ACTIVE"] } } });
  let updated = 0;
  for (const s of suppliers) {
    const connector = connectorFor(s);
    if (!connector.fetchCosts) continue;
    const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId: s.id, offers: { some: {} } }, orderBy: { updatedAt: "asc" }, take: limitPerSupplier });
    const rows = await connector.fetchCosts(connectorContext(s), items.map((i) => i.supplierSku));
    const touched: string[] = [];
    for (const r of rows) {
      const item = items.find((i) => i.supplierSku === r.supplierSku);
      if (!item || r.wholesaleCostCents === undefined || r.wholesaleCostCents === item.wholesaleCostCents) continue;
      await prisma.supplierCatalogItem.update({ where: { id: item.id }, data: { wholesaleCostCents: r.wholesaleCostCents } });
      await prisma.productVariant.updateMany({ where: { supplierCatalogItemId: item.id, fulfillmentType: "DROPSHIP" }, data: { wholesaleCostCents: r.wholesaleCostCents } });
      await audit({ actorType: "SUPPLIER", action: "supplier.cost_changed", entityType: "SupplierCatalogItem", entityId: item.id, metadata: { from: item.wholesaleCostCents, to: r.wholesaleCostCents, via: connector.key } });
      touched.push(item.id);
      updated++;
    }
    if (touched.length) {
      const variants = await prisma.supplierOffer.findMany({ where: { catalogItemId: { in: touched } }, select: { variantId: true } });
      await enqueue("pricing.check", { variantIds: variants.map((v) => v.variantId) });
    }
  }
  return updated;
}
