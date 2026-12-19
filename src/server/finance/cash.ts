import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { sumCents } from "@/lib/money";
import { pendingPayoutEstimate, simulatedFilter, type DataScope } from "./reports";

/** Once a supplier has packed and handed over (or the parcel moved), BidOnIce owes them for it. */
const OWED_PACKAGE_STATUSES = ["AWAITING_COLLECTION", "IN_TRANSIT", "DELIVERED", "DELAYED", "LOST", "RETURNED"] as const;
const COMMITTED_PO_STATUSES = ["APPROVED", "SENT", "PARTIALLY_RECEIVED", "RECEIVED"] as const;

/**
 * Cash position: money TikTok owes you, money you owe suppliers, and the working capital gap.
 * Supplier payables = dropship goods + per-package supplier fees for packages already handed over,
 * plus approved purchase orders, minus payments you recorded. Figures are estimates until settled.
 */
export async function cashPosition(scope: DataScope = "real") {
  const pending = await pendingPayoutEstimate(scope);
  const since30 = new Date(clock.ms() - 30 * DAY);
  const paidOut = await prisma.financeStatement.aggregate({ where: { paymentStatus: "PAID", statementTime: { gte: since30 }, ...(scope === "all" ? {} : { isSimulated: scope === "simulated" }) }, _sum: { settlementCents: true } });

  const suppliers = await prisma.supplier.findMany({ select: { id: true, name: true, fulfillmentFeeCents: true, shippingFeeCents: true, packagingFeeCents: true } });
  const packages = await prisma.package.findMany({
    where: { status: { in: [...OWED_PACKAGE_STATUSES] }, ...simulatedFilter(scope) },
    select: { supplierId: true, lines: { where: { status: { in: ["ACTIVE", "RETURNED"] } }, select: { quantity: true, unitCostCents: true, variant: { select: { fulfillmentType: true } } } } },
  });
  const openDropship = await prisma.orderLine.findMany({
    where: { status: "ACTIVE", variant: { fulfillmentType: "DROPSHIP" }, reservation: { status: "ACTIVE" }, order: simulatedFilter(scope) },
    select: { quantity: true, unitCostCents: true, reservation: { select: { warehouseId: true } } },
  });
  const warehouseOwner = new Map((await prisma.warehouse.findMany({ select: { id: true, supplierId: true } })).map((w) => [w.id, w.supplierId]));
  const pos = await prisma.purchaseOrder.findMany({ where: { status: { in: [...COMMITTED_PO_STATUSES] } }, select: { supplierId: true, totalCents: true } });
  const payments = await prisma.supplierPayment.groupBy({ by: ["supplierId"], _sum: { amountCents: true } });

  const rows = suppliers.map((s) => {
    const mine = packages.filter((p) => p.supplierId === s.id);
    const goods = sumCents(mine.flatMap((p) => p.lines.filter((l) => l.variant?.fulfillmentType === "DROPSHIP").map((l) => l.unitCostCents * l.quantity)));
    const fees = mine.length * (s.fulfillmentFeeCents + s.shippingFeeCents + s.packagingFeeCents);
    const poTotal = sumCents(pos.filter((p) => p.supplierId === s.id).map((p) => p.totalCents));
    const paid = payments.find((p) => p.supplierId === s.id)?._sum.amountCents ?? 0;
    const upcoming = sumCents(openDropship.filter((l) => l.reservation && warehouseOwner.get(l.reservation.warehouseId) === s.id).map((l) => l.unitCostCents * l.quantity));
    return { supplierId: s.id, name: s.name, accruedCents: goods + fees + poTotal, paidCents: paid, outstandingCents: goods + fees + poTotal - paid, upcomingCents: upcoming };
  }).filter((r) => r.accruedCents || r.paidCents || r.upcomingCents);

  const outstanding = sumCents(rows.map((r) => Math.max(0, r.outstandingCents)));
  const upcoming = sumCents(rows.map((r) => r.upcomingCents));
  return {
    pendingPayoutCents: pending.estimatedCents + pending.statementsProcessingCents,
    unsettledOrders: pending.unsettledOrders,
    paidOut30dCents: paidOut._sum.settlementCents ?? 0,
    supplierOutstandingCents: outstanding,
    supplierUpcomingCents: upcoming,
    // Cash you need on hand beyond what TikTok is about to pay out (positive = shortfall to cover).
    workingCapitalGapCents: outstanding + upcoming - (pending.estimatedCents + pending.statementsProcessingCents),
    suppliers: rows,
  };
}
