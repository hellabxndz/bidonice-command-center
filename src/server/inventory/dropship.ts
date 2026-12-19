import { prisma, type Tx } from "@/lib/db";
import { clock, HOUR } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import { notify } from "../notifications/notify";
import { ensureBalance } from "./reservations";
import { getSettings } from "../automation/settings";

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
      const changingSource = variant.supplierCatalogItemId !== item.id || variant.dropshipWarehouseId !== wh.id;
      if (changingSource && variant.balances.some((b) => b.reserved > 0)) throw new PermanentError("Orders are still reserved against the previous supplier item. Wait until they ship before relinking.");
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

export type StockFreshness = "fresh" | "aging" | "paused";

/** Paused at the configured max age (0 = never); "aging" (warning) from half of it. */
export function stockFreshness(updatedAt: Date | null, maxAgeHours: number, now = clock.ms()): StockFreshness {
  if (maxAgeHours <= 0) return "fresh";
  if (!updatedAt) return "paused";
  const age = now - updatedAt.getTime();
  if (age > maxAgeHours * HOUR) return "paused";
  if (age > (maxAgeHours * HOUR) / 2) return "aging";
  return "fresh";
}

type Via = "STAFF" | "PORTAL" | "WEBHOOK" | "FEED";
type Shortfall = { variantId: string; sku: string; reported: number; reserved: number };

/**
 * Records a supplier stock count (staff form, supplier portal or signed supplier webhook) and
 * mirrors it to the dropship variant. `supplierId`, when given, restricts the update to that
 * supplier's own catalog (portal/webhook isolation): other suppliers' items look "not found".
 */
export async function updateSupplierStock(input: { catalogItemId?: string; supplierId?: string; supplierSku?: string; quantity: number; actorUserId?: string | null; via: Via }) {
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
    await audit({ actorUserId: input.actorUserId ?? null, actorType: input.via === "STAFF" || input.via === "PORTAL" ? "USER" : "SUPPLIER", action: "supplier.stock_updated", entityType: "SupplierCatalogItem", entityId: item.id, metadata: { quantity: input.quantity, via: input.via } }, tx);
    return s;
  });
  await notifyShortfalls(shortfalls);
  return { catalogItemId: item.id, quantity: input.quantity, shortfalls: shortfalls.length };
}

/**
 * Batch update from a supplier's system (inventory feed or webhook): matches supplier SKUs within
 * that supplier's own catalog only. With `missingAsZero`, dropship-linked items absent from a full
 * feed are set to 0 (discontinued / sold out) rather than left at a stale number.
 */
export async function applyStockCounts(supplierId: string, counts: Map<string, number>, opts: { via: Via; actorUserId?: string | null; missingAsZero?: boolean }) {
  const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId }, include: { variants: { where: { fulfillmentType: "DROPSHIP" }, select: { id: true } } } });
  const known = new Set(items.map((i) => i.supplierSku));
  const unknown = [...counts.keys()].filter((k) => !known.has(k));
  const missing: string[] = [];
  let changed = 0;
  const allShortfalls: Shortfall[] = [];
  const now = clock.now();
  for (const item of items) {
    let qty = counts.get(item.supplierSku);
    if (qty === undefined) {
      if (!opts.missingAsZero || item.variants.length === 0) continue;
      missing.push(item.supplierSku);
      qty = 0;
    }
    const q = Math.max(0, Math.min(1_000_000, Math.floor(qty)));
    const s = await prisma.$transaction(async (tx) => {
      await tx.supplierCatalogItem.update({ where: { id: item.id }, data: { supplierReportedStock: q, stockUpdatedAt: now } });
      return mirrorStock(tx, item.id, opts.actorUserId ?? null);
    });
    if (item.supplierReportedStock !== q) changed++;
    allShortfalls.push(...s);
  }
  await audit({ actorUserId: opts.actorUserId ?? null, actorType: "SUPPLIER", action: "supplier.stock_batch", entityType: "Supplier", entityId: supplierId, metadata: { via: opts.via, received: counts.size, changed, unknown: unknown.length, missingSetToZero: missing.length } });
  await notifyShortfalls(allShortfalls);
  return { received: counts.size, matched: [...counts.keys()].filter((k) => known.has(k)).length, changed, unknown, missing, shortfalls: allShortfalls.length };
}

async function notifyShortfalls(shortfalls: Shortfall[]) {
  for (const s of shortfalls) {
    await notify({ type: "dropship.stock_short", severity: "CRITICAL", title: `Supplier stock below committed orders: ${s.sku}`, body: `The supplier now reports ${s.reported} unit(s) of ${s.sku}, but ${s.reserved} are already reserved for paid orders. Confirm with the supplier before they ship; affected orders may need cancelling in TikTok.`, entityType: "ProductVariant", entityId: s.variantId, dedupeKey: `dropship-short:${s.variantId}:${s.reported}:${s.reserved}` });
  }
}

/**
 * Mirrors the reported quantity into the dropship variant's supplier-stock balance:
 *   sellable = 0 if the count is older than the max age, else max(0, reported - supplier buffer)
 *   onHand   = max(sellable, reserved)   (units already committed to paid orders are never removed)
 */
async function mirrorStock(tx: Tx, catalogItemId: string, actorUserId: string | null) {
  const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: catalogItemId }, include: { supplier: { select: { stockBufferUnits: true } } } });
  const variants = await tx.productVariant.findMany({ where: { supplierCatalogItemId: item.id, fulfillmentType: "DROPSHIP", dropshipWarehouseId: { not: null } } });
  if (variants.length === 0) return [];
  const settings = await getSettings(tx);
  const shortfalls: Shortfall[] = [];
  const reported = item.supplierReportedStock ?? 0; // unknown stock is treated as none: never sell blind
  const paused = stockFreshness(item.stockUpdatedAt, settings.dropshipMaxStockAgeHours) === "paused";
  const sellable = paused ? 0 : Math.max(0, reported - item.supplier.stockBufferUnits);
  for (const v of variants) {
    const balance = await ensureBalance(tx, v.id, v.dropshipWarehouseId!);
    // Lock the row so a concurrent reservation cannot interleave with the mirror.
    const [row] = await tx.$queryRaw<{ onHand: number; reserved: number }[]>`SELECT "onHand", "reserved" FROM "InventoryBalance" WHERE "id" = ${balance.id} FOR UPDATE`;
    const next = Math.max(sellable, row.reserved);
    if (reported < row.reserved) shortfalls.push({ variantId: v.id, sku: v.sku, reported, reserved: row.reserved });
    if (next !== row.onHand) {
      await tx.inventoryBalance.update({ where: { id: balance.id }, data: { onHand: next } });
      const why = paused ? `Paused: supplier count older than ${settings.dropshipMaxStockAgeHours}h` : `Supplier reports ${reported}${item.supplier.stockBufferUnits ? `, buffer ${item.supplier.stockBufferUnits}` : ""}`;
      await tx.inventoryMovement.create({ data: { variantId: v.id, warehouseId: balance.warehouseId, type: "SUPPLIER_STOCK", quantity: next - row.onHand, refType: "SupplierCatalogItem", refId: item.id, actorUserId, note: why, createdAt: clock.now() } });
    }
  }
  return shortfalls;
}

/** Re-applies the mirror for one supplier's items (after its buffer changes). */
export async function remirrorSupplier(supplierId: string) {
  const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId, variants: { some: { fulfillmentType: "DROPSHIP" } } }, select: { id: true } });
  for (const i of items) await prisma.$transaction((tx) => mirrorStock(tx, i.id, null));
  return items.length;
}

/**
 * Scheduled (every 15 min): enforces stock freshness. Items past the max age stop selling (their
 * sellable quantity drops to 0 until a fresh count arrives); items past half of it raise a warning.
 */
export async function staleDropshipStockAlerts() {
  const settings = await getSettings();
  const items = await prisma.supplierCatalogItem.findMany({
    where: { variants: { some: { fulfillmentType: "DROPSHIP", active: true } } },
    include: { supplier: { select: { name: true } } },
  });
  if (settings.dropshipMaxStockAgeHours <= 0) {
    for (const i of items) await prisma.$transaction((tx) => mirrorStock(tx, i.id, null));
    return 0;
  }
  const aging = items.filter((i) => stockFreshness(i.stockUpdatedAt, settings.dropshipMaxStockAgeHours) !== "fresh");
  const paused = aging.filter((i) => stockFreshness(i.stockUpdatedAt, settings.dropshipMaxStockAgeHours) === "paused");
  // Re-apply every item: pauses newly stale ones, and resumes ones a settings change made fresh again.
  for (const i of items) await prisma.$transaction((tx) => mirrorStock(tx, i.id, null));
  const list = (xs: typeof items) => `${xs.slice(0, 10).map((s) => `${s.supplier.name} ${s.supplierSku}`).join(", ")}${xs.length > 10 ? ", …" : ""}`;
  const today = clock.now().toISOString().slice(0, 13);
  if (paused.length) {
    await notify({ type: "dropship.stock_paused", severity: "CRITICAL", title: `${paused.length} dropship item(s) paused: supplier stock out of date`, body: `No stock count in over ${settings.dropshipMaxStockAgeHours}h, so these stopped selling to avoid overselling: ${list(paused)}. They resume automatically when the supplier's next count arrives.`, dedupeKey: `dropship-paused:${today}:${paused.length}`, audience: ["OWNER", "MANAGER"] });
  }
  const warnOnly = aging.filter((i) => !paused.includes(i));
  if (warnOnly.length || paused.length) {
    await notify({ type: "dropship.stock_stale", severity: "WARNING", title: `${aging.length} dropship item(s) have aging supplier stock`, body: `Stock counts are getting old for: ${list(aging)}. Check the supplier's inventory sync or ask them to update counts.`, dedupeKey: `dropship-stale:${clock.now().toISOString().slice(0, 10)}`, audience: ["OWNER", "MANAGER"] });
  }
  return aging.length;
}
