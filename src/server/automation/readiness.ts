import { prisma } from "@/lib/db";
import { getSettings } from "./settings";
import { REQUIRED_FOR_AUTOPILOT } from "../tiktok/capabilities";

export type ReadinessCheck = { key: string; label: string; ok: boolean; detail?: string };

/** Every check must pass before AUTOPILOT can be enabled, and remain passing for it to act. */
export async function autopilotReadiness(): Promise<ReadinessCheck[]> {
  const s = await getSettings();
  const shops = await prisma.tikTokShop.findMany({ where: { isMock: false, status: { in: ["CONNECTED", "TOKEN_EXPIRING"] } }, include: { capabilities: true } });
  const shop = shops[0];
  const missingCaps = shop
    ? REQUIRED_FOR_AUTOPILOT.filter((c) => shop.capabilities.find((x) => x.capability === c)?.status !== "APPROVED")
    : REQUIRED_FOR_AUTOPILOT;
  const readySuppliers = await prisma.supplier.count({
    where: {
      active: true,
      integrationStatus: "ACTIVE",
      partnershipConfirmed: true,
      approvedForCustomerData: true,
      warehouses: { some: { active: true, country: "US", isApprovedShipFrom: true, tiktokWarehouseId: { not: null } } },
    },
  });
  return [
    { key: "tiktok", label: "Real TikTok Shop connected", ok: Boolean(shop), detail: shop ? shop.shopName : "No connected, non-sandbox shop" },
    { key: "capabilities", label: "Required TikTok API permissions approved", ok: Boolean(shop) && missingCaps.length === 0, detail: missingCaps.length ? `Missing: ${missingCaps.join(", ")}` : undefined },
    { key: "supplier", label: "Supplier onboarded (confirmed partnership, ACTIVE, approved ship-from warehouse mapped to TikTok)", ok: readySuppliers > 0 },
    { key: "limits", label: "Spending and operational limits configured", ok: s.maxDailyLabelSpendCents > 0 && s.maxLabelCostPerPackageCents > 0 && s.maxPackagesPerHour > 0 },
    { key: "e2e", label: "Owner confirmed end-to-end testing completed", ok: Boolean(s.e2eTestsConfirmedAt) },
  ];
}

export async function isAutopilotReady(): Promise<boolean> {
  return (await autopilotReadiness()).every((c) => c.ok);
}
