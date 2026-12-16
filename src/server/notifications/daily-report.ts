import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { formatCents } from "@/lib/money";
import { financialReport } from "../finance/reports";
import { notify } from "./notify";
import { sendAlertEmail } from "./email";

export async function buildDailyReport(day: Date = new Date(clock.ms() - DAY)) {
  const from = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  const to = new Date(from.getTime() + DAY);
  const scope = (await prisma.order.count({ where: { isSimulated: false } })) > 0 ? "real" : "simulated";
  const r = await financialReport(from, to, scope);
  const pendingShipments = await prisma.package.count({ where: { status: { in: ["OPEN", "FINALIZED", "LABEL_PENDING_APPROVAL", "LABEL_PURCHASED", "SUPPLIER_NOTIFIED", "SUPPLIER_ACKNOWLEDGED", "PACKING", "PACKED", "AWAITING_COLLECTION"] } } });
  const failed = await prisma.order.count({ where: { internalStatus: "NEEDS_ATTENTION" } });
  const exceptions = await prisma.package.count({ where: { status: { in: ["EXCEPTION", "DELAYED", "LOST"] } } });
  const low = await prisma.$queryRaw<{ sku: string; available: number }[]>`
    SELECT v."sku", COALESCE(SUM(b."onHand" - b."reserved"), 0)::int AS available
    FROM "ProductVariant" v LEFT JOIN "InventoryBalance" b ON b."variantId" = v."id"
    WHERE v."active" = true GROUP BY v."id" HAVING COALESCE(SUM(b."onHand" - b."reserved"), 0) <= MAX(v."lowStockThreshold") ORDER BY 2 ASC LIMIT 10`;
  const lines = [
    `BidOnIce daily report — ${from.toISOString().slice(0, 10)}${scope === "simulated" ? " (SIMULATED DATA)" : ""}`,
    `Units sold: ${r.totals.units}`,
    `Revenue (net of seller discounts, excl. tax): ${formatCents(r.totals.netProductRevenue + r.totals.customerShipping)}`,
    `Estimated profit: ${formatCents(r.totals.estimatedProfit)} | Settled profit: ${formatCents(r.totals.realizedProfit)} (${r.totals.settledOrders} settled orders)`,
    `Pending shipments: ${pendingShipments} | Orders needing attention: ${failed} | Shipping exceptions: ${exceptions}`,
    `Best sellers: ${r.byProduct.slice(0, 5).map((p) => `${p.key} (${p.units})`).join(", ") || "none"}`,
    `Low inventory: ${low.map((l) => `${l.sku} (${l.available})`).join(", ") || "none"}`,
  ];
  return { text: lines.join("\n"), report: r, pendingShipments, failed, low };
}

export async function sendDailyReport() {
  const { text } = await buildDailyReport();
  await notify({ type: "report.daily", severity: "INFO", title: "Daily business report", body: text, audience: ["OWNER"], dedupeKey: `daily:${clock.now().toISOString().slice(0, 10)}` });
  await sendAlertEmail("Daily business report", text);
}
