/**
 * Seed: safe defaults only.
 *  - Automation settings singleton in DEMO mode.
 *  - Supplier PROFILE placeholders (Everful, JB Jewelry, one template). These are NOT partners:
 *    integration NOT_CONFIGURED, partnershipConfirmed=false, no contact data invented.
 *  - `--demo` additionally creates clearly-labelled SAMPLE products, a simulated 3PL with a
 *    sandbox warehouse, owned sample inventory and a sandbox TikTok shop for DEMO mode.
 * Idempotent: safe to run repeatedly.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db";

const PROFILES = [
  { slug: "everful", name: "Everful", notes: "Supplier profile only. Not a confirmed partner or active integration. Record written authorization before enabling." },
  { slug: "jb-jewelry", name: "JB Jewelry", notes: "Supplier profile only. Not a confirmed partner or active integration. Record written authorization before enabling." },
  { slug: "additional-supplier", name: "Additional supplier (template)", notes: "Template profile. Rename and configure when a new supplier authorizes the arrangement." },
];

async function main() {
  const demo = process.argv.includes("--demo");
  await prisma.automationSettings.upsert({ where: { id: "singleton" }, create: { id: "singleton", mode: "DEMO" }, update: {} });
  for (const p of PROFILES) {
    await prisma.supplier.upsert({ where: { slug: p.slug }, create: { ...p, integrationMethod: "MANUAL", integrationStatus: "NOT_CONFIGURED", partnershipConfirmed: false, approvedForCustomerData: false }, update: {} });
  }
  console.log(`Seeded settings (DEMO) and ${PROFILES.length} supplier profiles (not configured).`);
  if (!demo) return;

  const sim = await prisma.supplier.upsert({
    where: { slug: "demo-3pl" },
    create: { slug: "demo-3pl", name: "Demo 3PL (simulated — not a real company)", integrationMethod: "PORTAL", integrationStatus: "SANDBOX", fulfillmentFeeCents: 150, packagingFeeCents: 25, processingTimeHours: 24, notes: "Exists only for DEMO mode." },
    update: {},
  });
  const wh = (await prisma.warehouse.findFirst({ where: { supplierId: sim.id } })) ?? (await prisma.warehouse.create({ data: { supplierId: sim.id, name: "Demo warehouse (simulated)", addressLine1: "0 Demo Way", city: "Dallas", state: "TX", postalCode: "75001", isApprovedShipFrom: true, tiktokWarehouseId: "DEMO-WH-1" } }));
  await prisma.tikTokShop.upsert({ where: { shopId: "SANDBOX-DEMO" }, create: { shopId: "SANDBOX-DEMO", shopName: "Sandbox shop (simulated — not TikTok)", isMock: true, status: "CONNECTED", grantedScopes: [] }, update: {} });

  const SAMPLES = [
    { name: "SAMPLE Tennis Bracelet", category: "TENNIS_BRACELET", stone: "CZ", variants: [["SAMPLE-TB-3-7-S", "3mm · 7in · Silver tone", 3, 7, "SILVER", 1100, 1800, 2900, 60], ["SAMPLE-TB-4-8-G", "4mm · 8in · Gold tone", 4, 8, "GOLD", 1400, 2200, 3500, 40]] },
    { name: "SAMPLE Tennis Chain", category: "TENNIS_CHAIN", stone: "CZ", variants: [["SAMPLE-TC-3-20-S", "3mm · 20in · Silver tone", 3, 20, "SILVER", 2600, 3900, 5900, 30]] },
    { name: "SAMPLE Cuban Link Chain", category: "CUBAN_CHAIN", stone: "NONE", variants: [["SAMPLE-CC-8-22-G", "8mm · 22in · Gold tone", 8, 22, "GOLD", 3800, 5500, 8900, 20]] },
  ] as const;
  for (const s of SAMPLES) {
    const product = (await prisma.product.findFirst({ where: { name: s.name } })) ?? (await prisma.product.create({ data: { name: s.name, category: s.category, stoneType: s.stone, material: "Brass / alloy (sample)", description: "Sample product for DEMO mode. Replace with your approved description." } }));
    for (const [sku, title, w, l, finish, cost, min, list, qty] of s.variants) {
      const v = await prisma.productVariant.upsert({ where: { sku }, create: { productId: product.id, sku, title, widthMm: w, lengthIn: l, finish, stoneType: s.stone, wholesaleCostCents: cost, importCostCents: 150, packagingCostCents: 50, minSellPriceCents: min, listPriceCents: list, weightGrams: 40, defaultSupplierId: sim.id }, update: {} });
      await prisma.inventoryBalance.upsert({ where: { variantId_warehouseId: { variantId: v.id, warehouseId: wh.id } }, create: { variantId: v.id, warehouseId: wh.id, onHand: qty }, update: {} });
    }
  }
  console.log("Seeded DEMO data: simulated 3PL + warehouse, sandbox shop, SAMPLE products with owned sample stock.");
}

main().then(() => prisma.$disconnect()).catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
