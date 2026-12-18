import { prisma, type Tx } from "@/lib/db";
import { clock, HOUR } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import { notify } from "../notifications/notify";
import { ensureBalance } from "./reservations";

/**
 * DROPSHIP mode: a variant is sold from a supplier's stock instead of BidOnIce-owned stock.
 *
 * The supplier-reported quantity of the linked catalog item is mirrored into the variant's
 * InventoryBalance at the supplier's warehouse, so the normal reservation path (one conditional
 * UPDATE per line, all-or-nothing per order, DB CHECK constraints) protects against overselling
 * the supplier's stock exactly as it does for owned stock. These balances are never counted as
 * owned inventory (valuation, purchase orders, restock) because the variant is DROPSHIP.
 *
 * Invariants:
 *  - one DROPSHIP variant per catalog item (two variants mirroring the same stock would double-sell it);
 *  - mirrored onHand = max(reported, reserved): units already committed to paid orders are never
 *    taken away by a lower supplier count — instead a critical alert is raised.
 */

export const DROPSHIP_STALE_AFTER_MS = 24 * HOUR;

export async function setDropship(userId: string, input: { variantId: string; catalogItemId: string; warehouseId: string }) {
  await prisma.$transaction(async (tx) => {
    const variant = await tx.productVariant.findUniqueOrThrow({ where: { id: input.variantId }, include: { balances: true } });
    const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: input.catalogItemId } });
    // Serialize links to the same catalog item so two SKUs can never claim it concurrently.
    await tx.$queryRaw`SELECT 1 FROM "SupplierCatalogItem" WHERE "id" = ${item.id} FOR UPDATE`;
    const wh = await tx.warehouse.findUniqueOrThrow({ where: { id: input.warehouseId } });
    if (wh.supplierId !== item.supplierId) throw new PermanentError("The warehouse must belong to the same supplier as the catalog item.");
    if (!wh.active) throw new PermanentError("That warehouse is inactive.");
    const other = await tx.productVariant.findFirst({ where: { supplierCatalogItemId: item.id, fulfillmentType: "DROPSHIP", NOT: { id: variant.id } } });
    if (other) throw new PermanentError(`Catalog item ${item.supplierSku} is already dropshipped as ${other.sku}. One SKU per supplier item prevents selling the same stock twice.`);
    if (variant.fulfillmentType === "OWNED") {
      const owned = variant.balances.filter((b) => b.onHand > 0 || b.reserved > 0 || b.inTransit > 0 || b.returned > 0);
      if (owned.length) throw new PermanentError("This SKU still has owned stock (on hand, reserved, inbound or returned). Sell or move it first, or create a separate dropship SKU.");
    } else {
      const moving = variant.balances.find((b) => b.warehouseId !== wh.id && b.reserved > 0);
      if (moving) throw new PermanentError("Orders are still reserved at the previous supplier warehouse. Wait until they ship before relinking.");
      // The previous supplier location no longer sells this SKU.
      for (const b of variant.balances.filter((b) => b.warehouseId !== wh.id)) {
        await tx.inventoryBalance.update({ where: { id: b.id }, data: { onHand: 0 } });
      }
    }
    await tx.productVariant.update({
      where: { id: variant.id },
      data: { fulfillmentType: "DROPSHIP", supplierCatalogItemId: item.id, dropshipWarehouseId: wh.id, defaultSupplierId: item.supplierId, wholesaleCostCents: item.wholesaleCostCents, importCostCents: 0 },
    });
    await ensureBalance(tx, variant.id, wh.id);
    await mirrorStock(tx, item.id, null);
    await audit({ actorUserId: userId, action: "variant.set_dropship", entityType: "ProductVariant", entityId: variant.id, metadata: { catalogItemId: item.id, supplierSku: item.supplierSku, warehouseId: wh.id } }, tx);
  });
}

export async function setOwned(userId: string, variantId: string) {
  await prisma.$transaction(async (tx) => {
    const variant = await tx.productVariant.findUniqueOrThrow({ where: { id: variantId }, include: { balances: true } });
    if (variant.fulfillmentType === "OWNED") return;
    if (variant.balances.some((b) => b.reserved > 0)) throw new PermanentError("Orders are still reserved against the supplier's stock. Wait until they ship.");
    // Supplier stock is not BidOnIce's: drop the mirrored quantity entirely.
    for (const b of variant.balances) await tx.inventoryBalance.update({ where: { id: b.id }, data: { onHand: 0 } });
    await tx.productVariant.update({ where: { id: variantId }, data: { fulfillmentType: "OWNED", dropshipWarehouseId: null } });
    await audit({ actorUserId: userId, action: "variant.set_owned", entityType: "ProductVariant", entityId: variantId }, tx);
  });
}

/**
 * Records a supplier stock count (staff form, supplier portal or signed supplier webhook) and
 * mirrors it to the dropship variant. `supplierId`, when given, restricts the update to that
 * supplier's own catalog (portal/webhook isolation): other suppliers' items look "not found".
 */
export async function updateSupplierStock(input: { catalogItemId?: string; supplierId?: string; supplierSku?: string; quantity: number; actorUserId?: string | null; via: "STAFF" | "PORTAL" | "WEBHOOK" }) {
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > 1_000_000) throw new PermanentError("Quantity must be a whole number from 0 to 1,000,000.");
  const item = input.catalogItemId
    ? await prisma.supplierCatalogItem.findUnique({ where: { id: input.catalogItemId } })
    : input.supplierId && input.supplierSku
      ? await prisma.supplierCatalogItem.findUnique({ where: { supplierId_supplierSku: { supplierId: input.supplierId, supplierSku: input.supplierSku } } })
      : null;
  if (!item || (input.supplierId && item.supplierId !== input.supplierId)) throw new ForbiddenError("Catalog item not found");
  const shortfalls = await prisma.$transaction(async (tx) => {
    await tx.supplierCatalogItem.update({ where: { id: item.id }, data: { supplierReportedStock: input.quantity, stockUpdatedAt: clock.now() } });
    const s = await mirrorStock(tx, item.id, input.actorUserId ?? null);
    await audit({ actorUserId: input.actorUserId ?? null, actorType: input.via === "STAFF" ? "USER" : input.via === "PORTAL" ? "USER" : "SUPPLIER", action: "supplier.stock_updated", entityType: "SupplierCatalogItem", entityId: item.id, metadata: { quantity: input.quantity, via: input.via } }, tx);
    return s;
  });
  for (const s of shortfalls) {
    await notify({ type: "dropship.stock_short", severity: "CRITICAL", title: `Supplier stock below committed orders: ${s.sku}`, body: `The supplier now reports ${s.reported} unit(s) of ${s.sku}, but ${s.reserved} are already reserved for paid orders. Confirm with the supplier before they ship; affected orders may need cancelling in TikTok.`, entityType: "ProductVariant", entityId: s.variantId, dedupeKey: `dropship-short:${s.variantId}:${s.reported}:${s.reserved}` });
  }
  return { catalogItemId: item.id, quantity: input.quantity, shortfalls: shortfalls.length };
}

/** Mirrors the reported quantity into the dropship variant's supplier-stock balance. */
async function mirrorStock(tx: Tx, catalogItemId: string, actorUserId: string | null) {
  const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: catalogItemId } });
  const variants = await tx.productVariant.findMany({ where: { supplierCatalogItemId: item.id, fulfillmentType: "DROPSHIP", dropshipWarehouseId: { not: null } } });
  const shortfalls: Array<{ variantId: string; sku: string; reported: number; reserved: number }> = [];
  const reported = item.supplierReportedStock ?? 0; // unknown stock is treated as none: never sell blind
  for (const v of variants) {
    const balance = await ensureBalance(tx, v.id, v.dropshipWarehouseId!);
    // Lock the row so a concurrent reservation cannot interleave with the mirror.
    const [row] = await tx.$queryRaw<{ onHand: number; reserved: number }[]>`SELECT "onHand", "reserved" FROM "InventoryBalance" WHERE "id" = ${balance.id} FOR UPDATE`;
    const next = Math.max(reported, row.reserved);
    if (reported < row.reserved) shortfalls.push({ variantId: v.id, sku: v.sku, reported, reserved: row.reserved });
    if (next !== row.onHand) {
      await tx.inventoryBalance.update({ where: { id: balance.id }, data: { onHand: next } });
      await tx.inventoryMovement.create({ data: { variantId: v.id, warehouseId: balance.warehouseId, type: "SUPPLIER_STOCK", quantity: next - row.onHand, refType: "SupplierCatalogItem", refId: item.id, actorUserId, note: `Supplier reports ${reported}`, createdAt: clock.now() } });
    }
  }
  return shortfalls;
}

/** Scheduled: dropship items whose supplier count is older than 24h are a stale-stock oversell risk. */
export async function staleDropshipStockAlerts() {
  const cutoff = new Date(clock.ms() - DROPSHIP_STALE_AFTER_MS);
  const stale = await prisma.supplierCatalogItem.findMany({
    where: { variants: { some: { fulfillmentType: "DROPSHIP", active: true } }, OR: [{ stockUpdatedAt: null }, { stockUpdatedAt: { lt: cutoff } }] },
    include: { supplier: { select: { name: true } } },
    take: 50,
  });
  if (stale.length === 0) return 0;
  await notify({
    type: "dropship.stock_stale",
    severity: "WARNING",
    title: `${stale.length} dropship item(s) have stale supplier stock`,
    body: `No stock update in 24h for: ${stale.slice(0, 10).map((s) => `${s.supplier.name} ${s.supplierSku}`).join(", ")}${stale.length > 10 ? ", …" : ""}. Ask the supplier to update counts (portal or webhook) to avoid selling items they no longer have.`,
    dedupeKey: `dropship-stale:${clock.now().toISOString().slice(0, 10)}`,
    audience: ["OWNER", "MANAGER"],
  });
  return stale.length;
}
