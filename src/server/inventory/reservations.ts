import type { Tx } from "@/lib/db";
import { clock } from "@/lib/clock";
import { getSettings } from "../automation/settings";
import { sourceSellableQuantity } from "./routing-policy";

/**
 * Owned-inventory operations. All run inside the caller's transaction. Reservation is a single
 * conditional UPDATE (available >= qty) so concurrent buyers of the last unit cannot both win;
 * the database CHECK constraints are a second line of defence.
 */
export async function tryReserve(tx: Tx, args: { orderLineId: string; variantId: string; warehouseId: string; quantity: number }): Promise<boolean> {
  // A previous all-or-nothing reservation may have been rolled back. Reuse the RELEASED
  // record rather than skipping it forever or creating a duplicate unique orderLineId.
  const previous = await tx.inventoryReservation.findUnique({ where: { orderLineId: args.orderLineId } });
  if (previous && previous.status !== "RELEASED") return false;
  const n = await tx.$executeRaw`
    UPDATE "InventoryBalance" SET "reserved" = "reserved" + ${args.quantity}, "updatedAt" = ${clock.now()}
    WHERE "variantId" = ${args.variantId} AND "warehouseId" = ${args.warehouseId} AND "onHand" - "reserved" >= ${args.quantity}`;
  if (n !== 1) return false;
  if (previous) {
    await tx.inventoryReservation.update({ where: { id: previous.id, status: "RELEASED" }, data: { variantId: args.variantId, warehouseId: args.warehouseId, quantity: args.quantity, status: "ACTIVE" } });
  } else {
    await tx.inventoryReservation.create({ data: { orderLineId: args.orderLineId, variantId: args.variantId, warehouseId: args.warehouseId, quantity: args.quantity } });
  }
  await tx.inventoryMovement.create({ data: { variantId: args.variantId, warehouseId: args.warehouseId, type: "RESERVED", quantity: args.quantity, refType: "OrderLine", refId: args.orderLineId, createdAt: clock.now() } });
  return true;
}

/** Candidate warehouses with enough available stock, best first. */
export async function candidateWarehouses(tx: Tx, variantId: string, quantity: number, opts: { requiredWarehouseId?: string | null; preferredSupplierId?: string | null; live?: boolean }) {
  const variant = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true, supplierCatalogItem: true } });
  if (!variant || variant.product.status !== "ACTIVE" || !variant.active || (opts.live && !opts.requiredWarehouseId)) return [];
  const settings = await getSettings(tx);
  // DROPSHIP: only the supplier's linked warehouse sells this SKU (its balance mirrors supplier stock).
  const dropshipOnly = variant?.fulfillmentType === "DROPSHIP" ? (variant.dropshipWarehouseId ?? "__none__") : null;
  if (dropshipOnly && opts.requiredWarehouseId && opts.requiredWarehouseId !== dropshipOnly) return [];
  const balances = await tx.inventoryBalance.findMany({
    where: { variantId, warehouse: { active: true }, ...(dropshipOnly ? { warehouseId: dropshipOnly } : opts.requiredWarehouseId ? { warehouseId: opts.requiredWarehouseId } : {}) },
    include: { warehouse: { include: { supplier: true } } },
  });
  return balances
    .filter((b) => sourceSellableQuantity(variant, b, { live: Boolean(opts.live), maxStockAgeHours: settings.dropshipMaxStockAgeHours, now: clock.ms() }) >= quantity)
    .sort((a, b) => {
      const pa = a.warehouse.supplierId === opts.preferredSupplierId ? 0 : 1;
      const pb = b.warehouse.supplierId === opts.preferredSupplierId ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (a.warehouse.isApprovedShipFrom !== b.warehouse.isApprovedShipFrom) return a.warehouse.isApprovedShipFrom ? -1 : 1;
      return b.onHand - b.reserved - (a.onHand - a.reserved) || a.warehouseId.localeCompare(b.warehouseId);
    })
    .map((b) => b.warehouseId);
}

export async function releaseReservation(tx: Tx, orderLineId: string, reason: string) {
  const r = await tx.inventoryReservation.findUnique({ where: { orderLineId } });
  if (!r || r.status !== "ACTIVE") return false;
  const upd = await tx.inventoryReservation.updateMany({ where: { id: r.id, status: "ACTIVE" }, data: { status: "RELEASED" } });
  if (upd.count !== 1) return false;
  await tx.$executeRaw`UPDATE "InventoryBalance" SET "reserved" = "reserved" - ${r.quantity}, "updatedAt" = ${clock.now()} WHERE "variantId" = ${r.variantId} AND "warehouseId" = ${r.warehouseId}`;
  await tx.inventoryMovement.create({ data: { variantId: r.variantId, warehouseId: r.warehouseId, type: "RELEASED", quantity: r.quantity, refType: "OrderLine", refId: orderLineId, note: reason } });
  return true;
}

/** Called on the first real carrier scan: the unit leaves owned stock. */
export async function consumeReservation(tx: Tx, orderLineId: string) {
  const r = await tx.inventoryReservation.findUnique({ where: { orderLineId } });
  if (!r || r.status !== "ACTIVE") return false;
  const upd = await tx.inventoryReservation.updateMany({ where: { id: r.id, status: "ACTIVE" }, data: { status: "CONSUMED" } });
  if (upd.count !== 1) return false;
  await tx.$executeRaw`UPDATE "InventoryBalance" SET "reserved" = "reserved" - ${r.quantity}, "onHand" = "onHand" - ${r.quantity}, "sold" = "sold" + ${r.quantity}, "updatedAt" = ${clock.now()} WHERE "variantId" = ${r.variantId} AND "warehouseId" = ${r.warehouseId}`;
  await tx.inventoryMovement.create({ data: { variantId: r.variantId, warehouseId: r.warehouseId, type: "SHIPPED", quantity: r.quantity, refType: "OrderLine", refId: orderLineId } });
  return true;
}

export async function ensureBalance(tx: Tx, variantId: string, warehouseId: string) {
  return tx.inventoryBalance.upsert({ where: { variantId_warehouseId: { variantId, warehouseId } }, create: { variantId, warehouseId }, update: {} });
}

/** Physically received, owned stock arrives at a warehouse (from a purchase order). */
export async function receiveStock(tx: Tx, args: { variantId: string; warehouseId: string; good: number; damaged: number; fromInTransit: boolean; refType?: string; refId?: string; actorUserId?: string }) {
  await ensureBalance(tx, args.variantId, args.warehouseId);
  const total = args.good + args.damaged;
  if (args.fromInTransit) {
    await tx.$executeRaw`UPDATE "InventoryBalance" SET "inTransit" = GREATEST(0, "inTransit" - ${total}) WHERE "variantId" = ${args.variantId} AND "warehouseId" = ${args.warehouseId}`;
  }
  await tx.$executeRaw`UPDATE "InventoryBalance" SET "onHand" = "onHand" + ${args.good}, "damaged" = "damaged" + ${args.damaged}, "updatedAt" = ${clock.now()} WHERE "variantId" = ${args.variantId} AND "warehouseId" = ${args.warehouseId}`;
  if (args.good) await tx.inventoryMovement.create({ data: { variantId: args.variantId, warehouseId: args.warehouseId, type: "RECEIVED", quantity: args.good, refType: args.refType, refId: args.refId, actorUserId: args.actorUserId } });
  if (args.damaged) await tx.inventoryMovement.create({ data: { variantId: args.variantId, warehouseId: args.warehouseId, type: "DAMAGED", quantity: args.damaged, refType: args.refType, refId: args.refId, actorUserId: args.actorUserId, note: "Damaged on receipt" } });
}

/** Manual stock adjustment (cycle count). Fails (CHECK constraint) rather than going negative or below reserved. */
export async function adjustStock(tx: Tx, args: { variantId: string; warehouseId: string; delta: number; field: "onHand" | "damaged"; note: string; actorUserId?: string }) {
  await ensureBalance(tx, args.variantId, args.warehouseId);
  if (args.field === "onHand") {
    await tx.$executeRaw`UPDATE "InventoryBalance" SET "onHand" = "onHand" + ${args.delta}, "updatedAt" = ${clock.now()} WHERE "variantId" = ${args.variantId} AND "warehouseId" = ${args.warehouseId}`;
  } else {
    // Moving owned units to damaged: onHand decreases, damaged increases.
    await tx.$executeRaw`UPDATE "InventoryBalance" SET "onHand" = "onHand" - ${args.delta}, "damaged" = "damaged" + ${args.delta}, "updatedAt" = ${clock.now()} WHERE "variantId" = ${args.variantId} AND "warehouseId" = ${args.warehouseId}`;
  }
  await tx.inventoryMovement.create({ data: { variantId: args.variantId, warehouseId: args.warehouseId, type: args.field === "onHand" ? "ADJUSTMENT" : "DAMAGED", quantity: args.delta, note: args.note, actorUserId: args.actorUserId } });
}

/** A returned unit arrives back; it waits in `returned` until inspected. */
export async function recordReturnArrival(tx: Tx, variantId: string, warehouseId: string, qty: number, refId: string) {
  await ensureBalance(tx, variantId, warehouseId);
  await tx.$executeRaw`UPDATE "InventoryBalance" SET "returned" = "returned" + ${qty} WHERE "variantId" = ${variantId} AND "warehouseId" = ${warehouseId}`;
  await tx.inventoryMovement.create({ data: { variantId, warehouseId, type: "RETURNED", quantity: qty, refType: "AfterSaleCase", refId } });
}

export async function inspectReturn(tx: Tx, variantId: string, warehouseId: string, qty: number, result: "RESTOCK" | "DAMAGED", refId: string, actorUserId?: string) {
  if (result === "RESTOCK") {
    await tx.$executeRaw`UPDATE "InventoryBalance" SET "returned" = "returned" - ${qty}, "onHand" = "onHand" + ${qty} WHERE "variantId" = ${variantId} AND "warehouseId" = ${warehouseId}`;
  } else {
    await tx.$executeRaw`UPDATE "InventoryBalance" SET "returned" = "returned" - ${qty}, "damaged" = "damaged" + ${qty} WHERE "variantId" = ${variantId} AND "warehouseId" = ${warehouseId}`;
  }
  await tx.inventoryMovement.create({ data: { variantId, warehouseId, type: result === "RESTOCK" ? "RESTOCKED" : "DAMAGED", quantity: qty, refType: "AfterSaleCase", refId, actorUserId } });
}
