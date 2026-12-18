import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { ForbiddenError, ParkedError, PermanentError } from "@/lib/errors";
import { authorizeExternalAction } from "../automation/guard";
import { receiveStock, ensureBalance } from "./reservations";
import type { Role } from "@/generated/prisma/enums";

/**
 * Supplier purchase orders. Creating a PO never spends money. A PO is approved by the owner,
 * or automatically only in AUTOPILOT within the separately authorized monthly restock budget.
 */
export async function createPurchaseOrder(userId: string, input: { supplierId: string; warehouseId: string; lines: Array<{ variantId: string; quantity: number; unitCostCents: number }>; importCostCents?: number; notes?: string }) {
  if (input.lines.length === 0 || input.lines.some((l) => l.quantity <= 0 || l.unitCostCents < 0)) throw new PermanentError("Invalid purchase order lines");
  const dropship = await prisma.productVariant.findFirst({ where: { id: { in: input.lines.map((l) => l.variantId) }, fulfillmentType: "DROPSHIP" }, select: { sku: true } });
  if (dropship) throw new PermanentError(`${dropship.sku} is a dropship SKU: it is sold from the supplier's stock, so there is nothing to purchase.`);
  const wh = await prisma.warehouse.findUniqueOrThrow({ where: { id: input.warehouseId } });
  const total = input.lines.reduce((a, l) => a + l.quantity * l.unitCostCents, 0) + (input.importCostCents ?? 0);
  const count = await prisma.purchaseOrder.count();
  const po = await prisma.purchaseOrder.create({
    data: {
      number: `PO-${clock.now().getUTCFullYear()}-${String(count + 1).padStart(5, "0")}`,
      supplierId: input.supplierId,
      warehouseId: wh.id,
      status: "PENDING_APPROVAL",
      totalCents: total,
      importCostCents: input.importCostCents ?? 0,
      createdById: userId,
      notes: input.notes,
      lines: { create: input.lines },
    },
  });
  await audit({ actorUserId: userId, action: "po.created", entityType: "PurchaseOrder", entityId: po.id, metadata: { totalCents: total } });
  // Attempt automatic approval (AUTOPILOT + budget). Otherwise an owner approval is requested.
  try {
    const d = await authorizeExternalAction({ kind: "PURCHASE_ORDER", entityType: "PurchaseOrder", entityId: po.id, amountCents: total, summary: `Approve ${po.number}: $${(total / 100).toFixed(2)}` });
    if (!d.simulated && !d.viaApproval) await markApproved(po.id, null);
  } catch (e) {
    if (!(e instanceof ParkedError)) throw e;
  }
  return po;
}

export async function approvePurchaseOrder(poId: string, userId: string, role: Role) {
  if (role !== "OWNER") throw new ForbiddenError("Only the owner approves purchase orders");
  await markApproved(poId, userId);
  await prisma.approval.updateMany({ where: { type: "PURCHASE_ORDER", entityId: poId, status: "PENDING" }, data: { status: "APPROVED", decidedById: userId, decidedAt: clock.now(), pendingKey: null } });
}

async function markApproved(poId: string, userId: string | null) {
  const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
  if (po.status !== "PENDING_APPROVAL") throw new PermanentError(`PO is ${po.status}`);
  await prisma.$transaction(async (tx) => {
    await tx.purchaseOrder.update({ where: { id: poId }, data: { status: "APPROVED", approvedById: userId, approvedAt: clock.now() } });
    for (const l of po.lines) {
      await ensureBalance(tx, l.variantId, po.warehouseId);
      await tx.inventoryBalance.update({ where: { variantId_warehouseId: { variantId: l.variantId, warehouseId: po.warehouseId } }, data: { inTransit: { increment: l.quantity } } });
      await tx.inventoryMovement.create({ data: { variantId: l.variantId, warehouseId: po.warehouseId, type: "PO_ORDERED", quantity: l.quantity, refType: "PurchaseOrder", refId: poId, actorUserId: userId } });
    }
  });
  await audit({ actorUserId: userId, action: userId ? "po.approved" : "po.auto_approved_within_budget", entityType: "PurchaseOrder", entityId: poId, metadata: { totalCents: po.totalCents } });
}

/** Records physically received units. Only now do they count as owned, available inventory. */
export async function receivePurchaseOrder(poId: string, userId: string, receipts: Array<{ lineId: string; good: number; damaged: number }>) {
  const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
  if (!["APPROVED", "SENT", "PARTIALLY_RECEIVED"].includes(po.status)) throw new PermanentError(`Cannot receive a ${po.status} PO`);
  await prisma.$transaction(async (tx) => {
    for (const r of receipts) {
      const line = po.lines.find((l) => l.id === r.lineId);
      if (!line) throw new PermanentError("Unknown PO line");
      if (r.good < 0 || r.damaged < 0 || line.receivedQty + line.damagedQty + r.good + r.damaged > line.quantity) throw new PermanentError("Received quantity exceeds ordered quantity");
      await receiveStock(tx, { variantId: line.variantId, warehouseId: po.warehouseId, good: r.good, damaged: r.damaged, fromInTransit: true, refType: "PurchaseOrder", refId: poId, actorUserId: userId });
      await tx.purchaseOrderLine.update({ where: { id: line.id }, data: { receivedQty: { increment: r.good }, damagedQty: { increment: r.damaged } } });
    }
    const lines = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: poId } });
    const done = lines.every((l) => l.receivedQty + l.damagedQty >= l.quantity);
    await tx.purchaseOrder.update({ where: { id: poId }, data: { status: done ? "RECEIVED" : "PARTIALLY_RECEIVED" } });
  });
  await audit({ actorUserId: userId, action: "po.received", entityType: "PurchaseOrder", entityId: poId, metadata: { receipts } });
}

/** Restock suggestions from the last 14 days' sell-through. Suggestions only — never auto-purchased. */
export async function restockRecommendations(coverDays = 14) {
  const since = new Date(clock.ms() - 14 * DAY);
  const variants = await prisma.productVariant.findMany({ where: { active: true, fulfillmentType: "OWNED" }, include: { balances: true, defaultSupplier: true } });
  const sold = await prisma.inventoryMovement.groupBy({ by: ["variantId"], where: { type: "RESERVED", createdAt: { gte: since } }, _sum: { quantity: true } });
  const soldMap = new Map(sold.map((s) => [s.variantId, s._sum.quantity ?? 0]));
  return variants
    .map((v) => {
      const available = v.balances.reduce((a, b) => a + b.onHand - b.reserved, 0);
      const inTransit = v.balances.reduce((a, b) => a + b.inTransit, 0);
      const daily = (soldMap.get(v.id) ?? 0) / 14;
      const target = Math.ceil(daily * coverDays) + v.lowStockThreshold;
      const suggest = Math.max(0, target - available - inTransit);
      const moq = v.defaultSupplier?.minimumOrderQty ?? 1;
      return { variantId: v.id, sku: v.sku, title: v.title, available, inTransit, dailyVelocity: Math.round(daily * 10) / 10, suggestedQty: suggest > 0 ? Math.max(suggest, moq) : 0, supplier: v.defaultSupplier?.name ?? null, supplierId: v.defaultSupplierId, unitCostCents: v.wholesaleCostCents };
    })
    .filter((r) => r.suggestedQty > 0)
    .sort((a, b) => b.dailyVelocity - a.dailyVelocity);
}
