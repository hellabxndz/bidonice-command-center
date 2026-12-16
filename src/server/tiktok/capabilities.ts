import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { gatewayForShop } from "./gateway";
import { TikTokPermissionError } from "./errors";
import { TT } from "./endpoints";
import type { TikTokGateway } from "./types";

/**
 * Integration capability checker. Rather than trusting scope names, each capability is
 * probed with a harmless READ call against the connected shop. Write capabilities (label
 * purchase, inventory update, combine) cannot be probed without side effects; they are
 * inferred from the read capability of the same API family and flagged as "inferred".
 */
type Probe = { key: string; label: string; endpoint: keyof typeof TT; probe?: (g: TikTokGateway) => Promise<unknown>; inferredFrom?: string };

const now = () => Math.floor(clock.ms() / 1000);

export const CAPABILITIES: Probe[] = [
  { key: "authorization", label: "Authorized shops", endpoint: "getAuthorizedShops", probe: (g) => g.getAuthorizedShops() },
  { key: "orders.read", label: "Order search & detail", endpoint: "searchOrders", probe: (g) => g.searchOrders({ updateTimeGe: now() - 3600, updateTimeLt: now() }) },
  { key: "products.read", label: "Product & SKU sync", endpoint: "searchProducts", probe: (g) => g.searchProducts({}) },
  { key: "inventory.write", label: "Inventory updates", endpoint: "updateInventory", inferredFrom: "products.read" },
  { key: "logistics.warehouses", label: "Warehouse sync", endpoint: "getWarehouses", probe: (g) => g.getWarehouses() },
  { key: "fulfillment.combine", label: "Package consolidation", endpoint: "searchCombinablePackages", probe: (g) => g.searchCombinablePackages() },
  { key: "fulfillment.labels", label: "TikTok Shipping labels & documents", endpoint: "createPackages", inferredFrom: "fulfillment.combine" },
  { key: "fulfillment.tracking", label: "Tracking", endpoint: "getTracking", inferredFrom: "fulfillment.combine" },
  { key: "aftersales.read", label: "Cancellations, returns & refunds", endpoint: "searchCancellations", probe: (g) => g.searchAfterSales({ updateTimeGe: now() - 3600 }) },
  { key: "finance.read", label: "Statements & settlements", endpoint: "getStatements", probe: (g) => g.getStatements({ statementTimeGe: now() - 86400, statementTimeLt: now() }) },
];

export const REQUIRED_FOR_AUTOPILOT = ["authorization", "orders.read", "products.read", "logistics.warehouses", "fulfillment.combine", "fulfillment.labels", "aftersales.read"];

export async function runCapabilityCheck(shopDbId: string, actorUserId?: string) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const results: Record<string, { status: "APPROVED" | "MISSING" | "ERROR" | "UNTESTED"; detail: string }> = {};
  let gw: TikTokGateway | null = null;
  try {
    gw = gatewayForShop(shop);
  } catch (e) {
    for (const c of CAPABILITIES) results[c.key] = { status: "ERROR", detail: e instanceof Error ? e.message : "gateway unavailable" };
  }
  if (gw) {
    for (const c of CAPABILITIES.filter((x) => x.probe)) {
      try {
        await c.probe!(gw);
        results[c.key] = { status: "APPROVED", detail: `Probe succeeded (${TT[c.endpoint].path})` };
      } catch (e) {
        results[c.key] = e instanceof TikTokPermissionError
          ? { status: "MISSING", detail: `Permission denied: ${e.message}. Request this scope in Partner Center.` }
          : { status: "ERROR", detail: e instanceof Error ? e.message.slice(0, 300) : "probe failed" };
      }
    }
    for (const c of CAPABILITIES.filter((x) => x.inferredFrom)) {
      const base = results[c.inferredFrom!];
      results[c.key] = base?.status === "APPROVED"
        ? { status: "UNTESTED", detail: `Inferred available from ${c.inferredFrom}; write calls are not probed (they have side effects). Verify with one owner-approved test.` }
        : { status: base?.status ?? "UNTESTED", detail: `Depends on ${c.inferredFrom}` };
    }
  }
  for (const [capability, r] of Object.entries(results)) {
    await prisma.capabilityCheck.upsert({
      where: { shopId_capability: { shopId: shop.id, capability } },
      create: { shopId: shop.id, capability, status: r.status, detail: r.detail, checkedAt: clock.now() },
      update: { status: r.status, detail: r.detail, checkedAt: clock.now() },
    });
  }
  await audit({ actorUserId, action: "tiktok.capability_check", entityType: "TikTokShop", entityId: shop.id, metadata: { results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])) } });
  return results;
}
