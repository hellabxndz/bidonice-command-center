"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { formAction, zCents, zId, zInt } from "@/lib/actions";
import { adjustStock } from "@/server/inventory/reservations";
import { approvePurchaseOrder, createPurchaseOrder, receivePurchaseOrder } from "@/server/inventory/purchasing";
import { checkLowStock } from "@/server/orders/ingest";

export const adjustAction = formAction("inventory.manage", z.object({
  variantId: zId, warehouseId: zId, delta: zInt.pipe(z.number().min(-10000).max(10000)), field: z.enum(["onHand", "damaged"]), note: z.string().min(3).max(300),
}), async (i, user) => {
  const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: i.variantId }, select: { fulfillmentType: true } });
  if (v.fulfillmentType === "DROPSHIP") throw new Error("This is a dropship SKU. Update the supplier's stock count on the supplier page instead.");
  await prisma.$transaction((tx) => adjustStock(tx, { ...i, actorUserId: user.id }));
  await audit({ actorUserId: user.id, action: "inventory.adjusted", entityType: "ProductVariant", entityId: i.variantId, metadata: i });
  await checkLowStock(i.variantId);
  return "Inventory adjusted.";
}, { path: "/inventory" });

export const createPoAction = formAction("purchase.create", z.object({
  supplierId: zId, warehouseId: zId, variantId: zId, quantity: zInt.pipe(z.number().min(1).max(100000)), unitCost: zCents, importCost: zCents.optional(), notes: z.string().max(500).optional(),
}), async (i, user) => {
  const po = await createPurchaseOrder(user.id, { supplierId: i.supplierId, warehouseId: i.warehouseId, lines: [{ variantId: i.variantId, quantity: i.quantity, unitCostCents: i.unitCost }], importCostCents: i.importCost, notes: i.notes });
  return `${po.number} created and sent for owner approval. No money has been spent.`;
}, { path: "/inventory" });

export const approvePoAction = formAction("purchase.approve", z.object({ poId: zId }), async (i, user) => {
  await approvePurchaseOrder(i.poId, user.id, user.role);
  return "Purchase order approved. Units are now tracked as in transit.";
}, { path: "/inventory" });

export const receivePoAction = formAction("inventory.manage", z.object({ poId: zId, lineId: zId, good: zInt.pipe(z.number().min(0)), damaged: zInt.pipe(z.number().min(0)) }), async (i, user) => {
  await receivePurchaseOrder(i.poId, user.id, [{ lineId: i.lineId, good: i.good, damaged: i.damaged }]);
  return "Receipt recorded. Good units are now owned, available inventory.";
}, { path: "/inventory" });
