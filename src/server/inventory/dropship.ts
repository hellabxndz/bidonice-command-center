import { prisma, type Tx } from "@/lib/db";
import { clock, HOUR } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, PermanentError } from "@/lib/errors";
import type { OfferStatus } from "@/generated/prisma/enums";
import { notify } from "../notifications/notify";
import { ensureBalance } from "./reservations";
import { getSettings } from "../automation/settings";

/**
 * Supplier-sourced (DROPSHIP) SKUs, independent of any single supplier.
 *
 * A SKU can have several SupplierOffers: a supplier catalog item (their SKU, wholesale cost and
 * reported stock) at one of that supplier's warehouses. ACTIVE offers sell; STANDBY offers are
 * linked backups used for price comparison; switching supplier is a status change, never code.
 *
 * Each ACTIVE offer's reported quantity is mirrored into the SKU's InventoryBalance at the offer's
 * warehouse, so the normal reservation path (one conditional UPDATE per line, all-or-nothing per
 * order, DB CHECK constraints) protects supplier stock from overselling exactly like owned stock.
 * These balances are never counted as owned inventory (valuation, purchase orders, restock).
 *
 * Invariants:
 *  - a catalog item is ACTIVE for at most one SKU (two SKUs mirroring the same stock would double-sell it);
 *  - mirrored onHand = max(sellable, reserved): units already committed to paid orders are never taken
 *    away — by a lower count, a stale count, or a supplier switch. In-flight orders keep their source.
 *  - an order is never silently moved to another supplier or warehouse; routing picks among ACTIVE
 *    sources only (and live orders must use the warehouse TikTok assigned).
 */

type Actor = string | null;

async function lockCatalogItem(tx: Tx, catalogItemId: string) {
  await tx.$queryRaw`SELECT 1 FROM "SupplierCatalogItem" WHERE "id" = ${catalogItemId} FOR UPDATE`;
}

async function assertCanActivate(tx: Tx, offer: { id?: string; variantId: string; catalogItemId: string }) {
  await lockCatalogItem(tx, offer.catalogItemId);
  const clash = await tx.supplierOffer.findFirst({ where: { catalogItemId: offer.catalogItemId, status: "ACTIVE", NOT: { variantId: offer.variantId } }, include: { variant: { select: { sku: true } }, catalogItem: { select: { supplierSku: true } } } });
  if (clash) throw new PermanentError(`Catalog item ${clash.catalogItem.supplierSku} is already selling as ${clash.variant.sku}. One SKU per supplier item prevents selling the same stock twice.`);
  const variant = await tx.productVariant.findUniqueOrThrow({ where: { id: offer.variantId }, include: { balances: true } });
  if (variant.fulfillmentType === "OWNED") {
    const owned = variant.balances.filter((b) => b.onHand > 0 || b.reserved > 0 || b.inTransit > 0 || b.returned > 0);
    if (owned.length) throw new PermanentError("This SKU still has owned stock (on hand, reserved, inbound or returned). Sell or move it first, or create a separate dropship SKU.");
  }
}

/** Keeps the SKU's "primary source" fields (shown in lists, used for cost estimates) in step with its offers. */
async function refreshPrimary(tx: Tx, variantId: string) {
  const primary = await tx.supplierOffer.findFirst({ where: { variantId, status: "ACTIVE" }, orderBy: [{ priority: "asc" }, { createdAt: "asc" }], include: { catalogItem: true } });
  if (primary) {
    await tx.productVariant.update({ where: { id: variantId }, data: { fulfillmentType: "DROPSHIP", supplierCatalogItemId: primary.catalogItemId, dropshipWarehouseId: primary.warehouseId, defaultSupplierId: primary.catalogItem.supplierId, wholesaleCostCents: primary.catalogItem.wholesaleCostCents, importCostCents: 0 } });
  } else {
    await tx.productVariant.update({ where: { id: variantId }, data: { dropshipWarehouseId: null } });
  }
}

/** Adds (or updates) a supplier source for a SKU. New sources start as STANDBY unless activated. */
export async function upsertOffer(userId: Actor, input: { variantId: string; catalogItemId: string; warehouseId: string; status?: OfferStatus; priority?: number; note?: string }) {
  return prisma.$transaction(async (tx) => {
    const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: input.catalogItemId } });
    const wh = await tx.warehouse.findUniqueOrThrow({ where: { id: input.warehouseId } });
    if (wh.supplierId !== item.supplierId) throw new PermanentError("The warehouse must belong to the same supplier as the catalog item.");
    if (!wh.active) throw new PermanentError("That warehouse is inactive.");
    const status = input.status ?? "STANDBY";
    if (status === "ACTIVE") await assertCanActivate(tx, input);
    const existing = await tx.supplierOffer.findUnique({ where: { variantId_catalogItemId: { variantId: input.variantId, catalogItemId: item.id } } });
    if (existing && existing.warehouseId !== wh.id) {
      // Moving a source to another warehouse: the old location stops selling new units (committed ones stay).
      await setBalanceToCommitted(tx, input.variantId, existing.warehouseId);
    }
    const offer = await tx.supplierOffer.upsert({
      where: { variantId_catalogItemId: { variantId: input.variantId, catalogItemId: item.id } },
      create: { variantId: input.variantId, catalogItemId: item.id, warehouseId: wh.id, status, priority: input.priority ?? 100, note: input.note },
      update: { warehouseId: wh.id, status, ...(input.priority !== undefined ? { priority: input.priority } : {}), ...(input.note !== undefined ? { note: input.note } : {}) },
    });
    if (status === "ACTIVE") await tx.productVariant.update({ where: { id: input.variantId }, data: { fulfillmentType: "DROPSHIP" } });
    await ensureBalance(tx, input.variantId, wh.id);
    await refreshPrimary(tx, input.variantId);
    await mirrorStock(tx, item.id, userId);
    await audit({ actorUserId: userId, action: existing ? "offer.updated" : "offer.added", entityType: "ProductVariant", entityId: input.variantId, metadata: { offerId: offer.id, supplierId: item.supplierId, supplierSku: item.supplierSku, warehouseId: wh.id, status } }, tx);
    return offer;
  });
}

/** Changes one source's status. Deactivating never strands paid orders: their units stay reserved. */
export async function setOfferStatus(userId: Actor, offerId: string, status: OfferStatus) {
  await prisma.$transaction(async (tx) => {
    const offer = await tx.supplierOffer.findUniqueOrThrow({ where: { id: offerId } });
    if (status === "ACTIVE") await assertCanActivate(tx, offer);
    await tx.supplierOffer.update({ where: { id: offerId }, data: { status } });
    if (status === "ACTIVE") await tx.productVariant.update({ where: { id: offer.variantId }, data: { fulfillmentType: "DROPSHIP" } });
    await refreshPrimary(tx, offer.variantId);
    await mirrorStock(tx, offer.catalogItemId, userId);
    await audit({ actorUserId: userId, action: "offer.status_changed", entityType: "ProductVariant", entityId: offer.variantId, metadata: { offerId, status } }, tx);
  });
}

/**
 * Switches a SKU to sell from one supplier source: it becomes the only ACTIVE (primary) source and
 * the others go to STANDBY. Orders already placed keep the source they were routed to.
 */
export async function switchToOffer(userId: Actor, offerId: string) {
  await prisma.$transaction(async (tx) => {
    const target = await tx.supplierOffer.findUniqueOrThrow({ where: { id: offerId }, include: { catalogItem: true } });
    await assertCanActivate(tx, target);
    const others = await tx.supplierOffer.findMany({ where: { variantId: target.variantId, status: "ACTIVE", NOT: { id: target.id } } });
    for (const o of others) await tx.supplierOffer.update({ where: { id: o.id }, data: { status: "STANDBY" } });
    await tx.supplierOffer.update({ where: { id: target.id }, data: { status: "ACTIVE", priority: 1 } });
    await tx.productVariant.update({ where: { id: target.variantId }, data: { fulfillmentType: "DROPSHIP" } });
    await refreshPrimary(tx, target.variantId);
    for (const catalogItemId of new Set([target.catalogItemId, ...others.map((o) => o.catalogItemId)])) await mirrorStock(tx, catalogItemId, userId);
    await audit({ actorUserId: userId, action: "offer.switched", entityType: "ProductVariant", entityId: target.variantId, metadata: { toOfferId: target.id, toSupplierId: target.catalogItem.supplierId, standby: others.map((o) => o.id) } }, tx);
  });
}

/** Compatibility helper: sell this SKU from exactly this supplier item and warehouse. */
export async function setDropship(userId: Actor, input: { variantId: string; catalogItemId: string; warehouseId: string }) {
  // Check before creating anything, so a refused link leaves no stray source behind.
  await prisma.$transaction(async (tx) => {
    const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: input.catalogItemId } });
    const wh = await tx.warehouse.findUniqueOrThrow({ where: { id: input.warehouseId } });
    if (wh.supplierId !== item.supplierId) throw new PermanentError("The warehouse must belong to the same supplier as the catalog item.");
    await assertCanActivate(tx, input);
  });
  const offer = await upsertOffer(userId, { ...input, status: "STANDBY" });
  await switchToOffer(userId, offer.id);
  return offer;
}

/** Back to owned inventory: all supplier sources stop selling new units (committed units still ship). */
export async function setOwned(userId: Actor, variantId: string) {
  await prisma.$transaction(async (tx) => {
    const variant = await tx.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    if (variant.fulfillmentType === "OWNED") return;
    const offers = await tx.supplierOffer.findMany({ where: { variantId } });
    for (const o of offers) await tx.supplierOffer.update({ where: { id: o.id }, data: { status: "DISABLED" } });
    for (const b of await tx.inventoryBalance.findMany({ where: { variantId } })) await tx.inventoryBalance.update({ where: { id: b.id }, data: { onHand: b.reserved } });
    await tx.productVariant.update({ where: { id: variantId }, data: { fulfillmentType: "OWNED", dropshipWarehouseId: null } });
    await audit({ actorUserId: userId, action: "variant.set_owned", entityType: "ProductVariant", entityId: variantId }, tx);
  });
}

async function setBalanceToCommitted(tx: Tx, variantId: string, warehouseId: string) {
  const b = await tx.inventoryBalance.findUnique({ where: { variantId_warehouseId: { variantId, warehouseId } } });
  if (b && b.onHand !== b.reserved) await tx.inventoryBalance.update({ where: { id: b.id }, data: { onHand: b.reserved } });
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
  const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId }, include: { offers: { where: { status: "ACTIVE" }, select: { id: true } } } });
  const known = new Set(items.map((i) => i.supplierSku));
  const unknown = [...counts.keys()].filter((k) => !known.has(k));
  const missing: string[] = [];
  let changed = 0;
  const allShortfalls: Shortfall[] = [];
  const now = clock.now();
  for (const item of items) {
    let qty = counts.get(item.supplierSku);
    if (qty === undefined) {
      if (!opts.missingAsZero || item.offers.length === 0) continue;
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
  const item = await tx.supplierCatalogItem.findUniqueOrThrow({ where: { id: catalogItemId }, include: { supplier: { select: { stockBufferUnits: true, active: true } } } });
  const offers = await tx.supplierOffer.findMany({ where: { catalogItemId: item.id, variant: { fulfillmentType: "DROPSHIP" } }, include: { variant: true } });
  if (offers.length === 0) return [];
  const settings = await getSettings(tx);
  const shortfalls: Shortfall[] = [];
  const reported = item.supplierReportedStock ?? 0; // unknown stock is treated as none: never sell blind
  const paused = stockFreshness(item.stockUpdatedAt, settings.dropshipMaxStockAgeHours) === "paused";
  const sellable = paused ? 0 : Math.max(0, reported - item.supplier.stockBufferUnits);
  for (const offer of offers) {
    const v = offer.variant;
    const selling = offer.status === "ACTIVE" && item.supplier.active;
    const balance = await ensureBalance(tx, v.id, offer.warehouseId);
    // Lock the row so a concurrent reservation cannot interleave with the mirror.
    const [row] = await tx.$queryRaw<{ onHand: number; reserved: number }[]>`SELECT "onHand", "reserved" FROM "InventoryBalance" WHERE "id" = ${balance.id} FOR UPDATE`;
    // Standby/disabled sources sell nothing new; units committed to paid orders always stay.
    const next = Math.max(selling ? sellable : 0, row.reserved);
    if (reported < row.reserved) shortfalls.push({ variantId: v.id, sku: v.sku, reported, reserved: row.reserved });
    if (next !== row.onHand) {
      await tx.inventoryBalance.update({ where: { id: balance.id }, data: { onHand: next } });
      const why = !selling ? `Source ${offer.status.toLowerCase()}: not selling` : paused ? `Paused: supplier count older than ${settings.dropshipMaxStockAgeHours}h` : `Supplier reports ${reported}${item.supplier.stockBufferUnits ? `, buffer ${item.supplier.stockBufferUnits}` : ""}`;
      await tx.inventoryMovement.create({ data: { variantId: v.id, warehouseId: balance.warehouseId, type: "SUPPLIER_STOCK", quantity: next - row.onHand, refType: "SupplierCatalogItem", refId: item.id, actorUserId, note: why, createdAt: clock.now() } });
    }
  }
  return shortfalls;
}

/** Re-applies the mirror for one supplier's items (after its buffer changes). */
export async function remirrorSupplier(supplierId: string) {
  const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId, offers: { some: {} } }, select: { id: true } });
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
    where: { offers: { some: { status: "ACTIVE", variant: { fulfillmentType: "DROPSHIP", active: true } } } },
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
