import { prisma } from "@/lib/db";
import { PermanentError } from "@/lib/errors";
import { processTikTokWebhook } from "../webhooks/tiktok";
import { reconcileRecentOrders, syncOrder } from "../orders/ingest";
import { evaluateFulfillmentQueue } from "../fulfillment/consolidation";
import { fetchLabelDocument, purchaseLabel, verifyLabelJob } from "../fulfillment/labels";
import { syncPackageTracking, trackingSweep } from "../fulfillment/tracking";
import { cancelSupplierAssignment, checkSupplierTimeouts, dispatchToSupplier } from "../suppliers/dispatch";
import { syncAfterSales, staleCaseAlerts } from "../aftersales/sync";
import { syncSettlements } from "../finance/settlement";
import { tokenMaintenance } from "../tiktok/tokens";
import { runCapabilityCheck } from "../tiktok/capabilities";
import { pushInventory, syncProducts, syncWarehouses } from "../tiktok/sync";
import { sendDailyReport } from "../notifications/daily-report";
import { sendAlertEmail } from "../notifications/email";
import { runRetention } from "../maintenance/retention";
import { staleDropshipStockAlerts } from "../inventory/dropship";
import { enqueueDueStockFeeds, syncSupplierStockFeed } from "../suppliers/stock-feed";
import { profitabilityAlerts } from "../finance/profitability";
import { pollConnectorOrders, syncConnectorCosts } from "../suppliers/connector-sync";

export type JobContext = { jobId: string; attempt: number; now: Date };
export type JobHandler = (payload: Record<string, unknown>, ctx: JobContext) => Promise<unknown>;

const str = (p: Record<string, unknown>, k: string): string => {
  const v = p[k];
  if (typeof v !== "string" || !v) throw new PermanentError(`Job payload missing ${k}`);
  return v;
};

async function forEachShop(fn: (shopId: string) => Promise<unknown>) {
  const shops = await prisma.tikTokShop.findMany({ where: { status: { in: ["CONNECTED", "TOKEN_EXPIRING"] } } });
  for (const s of shops) await fn(s.id);
}

export const handlers: Record<string, JobHandler> = {
  "tiktok.webhook": (p) => processTikTokWebhook(str(p, "eventId")),
  "order.sync": (p) => syncOrder(str(p, "shopId"), str(p, "orderId")),
  "orders.reconcile": (p) => (p.shopId ? reconcileRecentOrders(str(p, "shopId")) : forEachShop((id) => reconcileRecentOrders(id))),
  "fulfillment.evaluate": () => evaluateFulfillmentQueue(),
  "label.purchase": (p) => purchaseLabel(str(p, "packageId")),
  "label.verify": (p) => verifyLabelJob(str(p, "packageId")),
  "label.document": (p) => fetchLabelDocument(str(p, "packageId")),
  "supplier.dispatch": (p) => dispatchToSupplier(str(p, "packageId")),
  "supplier.cancel": (p) => cancelSupplierAssignment(str(p, "packageId")),
  "supplier.timeouts": () => checkSupplierTimeouts(),
  "tracking.sync": (p) => syncPackageTracking(str(p, "packageId")),
  "tracking.sweep": () => trackingSweep(),
  "aftersales.sync": (p) => (p.shopId ? syncAfterSales(str(p, "shopId")) : forEachShop((id) => syncAfterSales(id))),
  "aftersales.stale": () => staleCaseAlerts(),
  "finance.sync": (p) => (p.shopId ? syncSettlements(str(p, "shopId")) : forEachShop((id) => syncSettlements(id))),
  "tokens.maintenance": () => tokenMaintenance(),
  "tiktok.capabilities": (p) => runCapabilityCheck(str(p, "shopId")),
  "tiktok.products.sync": (p) => syncProducts(str(p, "shopId")),
  "tiktok.warehouses.sync": (p) => syncWarehouses(str(p, "shopId")),
  "tiktok.inventory.push": (p) => (p.shopId ? pushInventory(str(p, "shopId")) : forEachShop((id) => pushInventory(id))),
  "notifications.daily": () => sendDailyReport(),
  "notifications.email": (p) => sendAlertEmail(String(p.title ?? "Alert"), String(p.body ?? "")),
  "maintenance.retention": () => runRetention(),
  "dropship.stale": () => staleDropshipStockAlerts(),
  "supplier.stock.due": () => enqueueDueStockFeeds(),
  "supplier.connector.poll": () => pollConnectorOrders(),
  "supplier.connector.costs": () => syncConnectorCosts(),
  "pricing.check": (p) => profitabilityAlerts(Array.isArray(p.variantIds) ? (p.variantIds as string[]) : undefined),
  "supplier.stock.sync": (p) => syncSupplierStockFeed(str(p, "supplierId")),
};
