import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { randomToken } from "@/lib/crypto";
import { PermanentError } from "@/lib/errors";
import { getSettings } from "../automation/settings";
import { sandboxCreateOrder } from "../tiktok/sandbox";
import { syncOrder } from "../orders/ingest";

/**
 * DEMO data: a sandbox TikTok shop and SIMULATED orders that flow through the real ingest,
 * reservation, consolidation and label code paths against the sandbox gateway. Everything
 * created here is flagged isSimulated / isMock and excluded from "real" financial reports.
 */
export async function ensureSandboxShop(userId: string) {
  const existing = await prisma.tikTokShop.findFirst({ where: { isMock: true } });
  if (existing) return existing;
  const shop = await prisma.tikTokShop.create({ data: { shopId: `SANDBOX-${randomToken(4)}`, shopName: "Sandbox shop (simulated — not TikTok)", isMock: true, status: "CONNECTED", grantedScopes: [] } });
  await audit({ actorUserId: userId, action: "demo.sandbox_shop_created", entityType: "TikTokShop", entityId: shop.id });
  return shop;
}

export async function generateSandboxOrders(userId: string, count: number) {
  const settings = await getSettings();
  if (settings.mode !== "DEMO") throw new PermanentError("Sandbox orders can only be generated in DEMO mode.");
  const shop = await ensureSandboxShop(userId);
  const variants = await prisma.productVariant.findMany({ where: { active: true, balances: { some: { onHand: { gt: 0 } } } }, include: { product: true }, take: 50 });
  if (variants.length === 0) throw new PermanentError("Add products and receive owned inventory first — sandbox orders use your real catalog SKUs.");
  const buyers = Math.max(1, Math.ceil(count / 2)); // repeat buyers exercise consolidation
  const made: string[] = [];
  for (let n = 0; n < Math.min(count, 25); n++) {
    const v = variants[Math.floor(Math.random() * variants.length)];
    const orderId = `SIM${clock.ms()}${n}`;
    const buyer = `simbuyer${Math.floor(Math.random() * buyers)}`;
    const price = Math.max(v.minSellPriceCents, v.listPriceCents || 1500);
    await sandboxCreateOrder({
      shopId: shop.shopId, orderId, buyerId: buyer,
      address: { name: "Simulated Buyer", line1: "1 Example Way", city: "Austin", state: "TX", zip: `7870${buyer.slice(-1)}` },
      items: [{ lineItemId: `${orderId}-1`, skuId: v.tiktokSkuId ?? `SIMSKU-${v.sku}`, sellerSku: v.sku, productName: `${v.product.name} — ${v.title}`, priceCents: price }],
      shippingFeeCents: 0, taxCents: Math.round(price * 0.0825),
    });
    await syncOrder(shop.id, orderId);
    made.push(orderId);
  }
  await audit({ actorUserId: userId, action: "demo.sandbox_orders", metadata: { count: made.length } });
  return made.length;
}
