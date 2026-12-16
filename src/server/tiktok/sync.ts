import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { parseMoneyToCents } from "@/lib/money";
import { authorizeExternalAction } from "../automation/guard";
import { actionGateway, gatewayForShop } from "./gateway";

/**
 * Product/SKU sync: TikTok listings are linked to BidOnIce products by TikTok id or seller SKU.
 * Costs, suppliers and auction eligibility are NEVER overwritten from TikTok.
 */
export async function syncProducts(shopDbId: string) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const gw = gatewayForShop(shop);
  let pageToken: string | undefined;
  let linked = 0;
  let unmatched = 0;
  do {
    const page = await gw.searchProducts({ pageToken });
    for (const p of page.products) {
      for (const s of p.skus) {
        const variant = await prisma.productVariant.findFirst({ where: { OR: [{ tiktokSkuId: s.id }, ...(s.seller_sku ? [{ sku: s.seller_sku }] : [])] } });
        if (!variant) {
          unmatched++;
          continue;
        }
        await prisma.productVariant.update({ where: { id: variant.id }, data: { tiktokSkuId: s.id, ...(s.price?.sale_price && !variant.listPriceCents ? { listPriceCents: parseMoneyToCents(s.price.sale_price) } : {}) } });
        const product = await prisma.product.findUnique({ where: { id: variant.productId } });
        if (product && !product.tiktokProductId) {
          const taken = await prisma.product.findUnique({ where: { tiktokProductId: p.id } });
          if (!taken) await prisma.product.update({ where: { id: product.id }, data: { tiktokProductId: p.id, tiktokCategoryId: p.category_id ?? null } });
        }
        linked++;
      }
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  await audit({ action: "tiktok.products_synced", entityType: "TikTokShop", entityId: shop.id, metadata: { linked, unmatched } });
  return { linked, unmatched };
}

export async function syncWarehouses(shopDbId: string) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const list = await gatewayForShop(shop).getWarehouses();
  for (const w of list) {
    const data = { shopId: shop.id, name: w.name, type: w.type ?? null, isDefault: Boolean(w.is_default), effectStatus: w.effect_status ?? null, addressSummary: [w.city, w.state].filter(Boolean).join(", ") || null, syncedAt: clock.now() };
    await prisma.tikTokWarehouse.upsert({ where: { id: w.id }, create: { id: w.id, ...data }, update: data });
  }
  return { warehouses: list.length };
}

/**
 * Pushes owned, available inventory (on hand − reserved) to TikTok per mapped warehouse.
 * Supplier catalog stock is never pushed — only units BidOnIce actually owns.
 */
export async function pushInventory(shopDbId: string) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const decision = await authorizeExternalAction({ kind: "TIKTOK_INVENTORY_PUSH", entityType: "TikTokShop", entityId: shop.id, summary: "Sync inventory to TikTok" });
  const gw = actionGateway(shop, decision.simulated);
  const variants = await prisma.productVariant.findMany({ where: { tiktokSkuId: { not: null }, product: { tiktokProductId: { not: null } } }, include: { product: true, balances: { include: { warehouse: true } } } });
  const byProduct = new Map<string, Array<{ skuId: string; warehouseId: string; quantity: number }>>();
  for (const v of variants) {
    for (const b of v.balances.filter((x) => x.warehouse.tiktokWarehouseId)) {
      const arr = byProduct.get(v.product.tiktokProductId!) ?? [];
      arr.push({ skuId: v.tiktokSkuId!, warehouseId: b.warehouse.tiktokWarehouseId!, quantity: Math.max(0, b.onHand - b.reserved) });
      byProduct.set(v.product.tiktokProductId!, arr);
    }
  }
  for (const [productId, skus] of byProduct) await gw.updateInventory(productId, skus);
  return { products: byProduct.size, simulated: decision.simulated };
}
