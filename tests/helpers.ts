import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { hmacSha256Hex } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth/password";
import { runJobs } from "@/server/jobs/runner";
import { ingestTikTokWebhook } from "@/server/webhooks/tiktok";
import { resetSandboxControl, sandboxCreateOrder, type SandboxOrderInput } from "@/server/tiktok/sandbox";
import { supplierFaults } from "@/server/suppliers/adapter";

export const T0 = new Date("2026-12-01T15:00:00Z");

export async function resetDb() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  resetSandboxControl();
  supplierFaults.failRate = 0;
  supplierFaults.rejectSkus.clear();
  clock.set(T0);
}

let pwHash: string | null = null;
export async function makeUser(role: "OWNER" | "MANAGER" | "LIVE_HOST" | "FULFILLMENT_PARTNER", extra: { supplierId?: string; email?: string } = {}) {
  pwHash ??= await hashPassword("correct-horse-battery");
  return prisma.user.create({ data: { email: extra.email ?? `${role.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}@bidonice.test`, name: role, role, passwordHash: pwHash, supplierId: extra.supplierId, hourlyRateCents: 2000 } });
}

export type Fixture = Awaited<ReturnType<typeof seedFixture>>;

/** One sandbox shop, two suppliers with warehouses, a few products with owned stock. */
export async function seedFixture(opts: { stock?: number; onboarded?: boolean } = {}) {
  const stock = opts.stock ?? 50;
  const owner = await makeUser("OWNER");
  const shop = await prisma.tikTokShop.create({ data: { shopId: "SHOP1", shopName: "Sandbox Shop", isMock: true, status: "CONNECTED", shopCipher: "SANDBOX_SHOP1" } });
  const onboarded = opts.onboarded ?? false;
  const supA = await prisma.supplier.create({
    data: { name: "Supplier A (test)", slug: "supplier-a", integrationMethod: "PORTAL", integrationStatus: onboarded ? "ACTIVE" : "SANDBOX", partnershipConfirmed: onboarded, approvedForCustomerData: onboarded, fulfillmentFeeCents: 150, shippingFeeCents: 0, packagingFeeCents: 25, processingTimeHours: 24 },
  });
  const supB = await prisma.supplier.create({ data: { name: "Supplier B (test)", slug: "supplier-b", integrationMethod: "WEBHOOK", integrationStatus: "SANDBOX", fulfillmentFeeCents: 200 } });
  const whA = await prisma.warehouse.create({ data: { supplierId: supA.id, name: "A — Los Angeles", addressLine1: "1 Test St", city: "Los Angeles", state: "CA", postalCode: "90001", tiktokWarehouseId: "TTW-A", isApprovedShipFrom: true } });
  const whB = await prisma.warehouse.create({ data: { supplierId: supB.id, name: "B — Miami", addressLine1: "2 Test Ave", city: "Miami", state: "FL", postalCode: "33101", tiktokWarehouseId: "TTW-B", isApprovedShipFrom: false } });
  const product = await prisma.product.create({ data: { name: "Tennis Bracelet", category: "TENNIS_BRACELET", stoneType: "CZ", tiktokProductId: "TTP-1" } });
  const chain = await prisma.product.create({ data: { name: "Cuban Chain", category: "CUBAN_CHAIN", stoneType: "NONE", tiktokProductId: "TTP-2" } });
  const variants = await Promise.all([
    prisma.productVariant.create({ data: { productId: product.id, sku: "TB-3MM-7-SLV", tiktokSkuId: "TTS-1", title: "Tennis Bracelet 3mm 7in Silver", widthMm: 3, lengthIn: 7, finish: "SILVER", wholesaleCostCents: 100, importCostCents: 20, packagingCostCents: 10, minSellPriceCents: 800, listPriceCents: 1200, weightGrams: 20, defaultSupplierId: supA.id } }),
    prisma.productVariant.create({ data: { productId: product.id, sku: "TB-4MM-8-GLD", tiktokSkuId: "TTS-2", title: "Tennis Bracelet 4mm 8in Gold", widthMm: 4, lengthIn: 8, finish: "GOLD", wholesaleCostCents: 150, importCostCents: 20, packagingCostCents: 10, minSellPriceCents: 1000, listPriceCents: 1500, weightGrams: 25, defaultSupplierId: supA.id } }),
    prisma.productVariant.create({ data: { productId: chain.id, sku: "CC-5MM-20-GLD", tiktokSkuId: "TTS-3", title: "Cuban Chain 5mm 20in Gold", widthMm: 5, lengthIn: 20, finish: "GOLD", wholesaleCostCents: 400, importCostCents: 50, packagingCostCents: 15, minSellPriceCents: 2000, listPriceCents: 3500, weightGrams: 60, defaultSupplierId: supA.id } }),
  ]);
  for (const v of variants) await prisma.inventoryBalance.create({ data: { variantId: v.id, warehouseId: whA.id, onHand: stock } });
  await prisma.automationSettings.create({ data: { id: "singleton" } });
  return { owner, shop, supA, supB, whA, whB, product, chain, variants };
}

let orderSeq = 1000;
export function nextOrderId() {
  return `57${++orderSeq}`;
}

/** Creates a sandbox order and delivers a correctly signed ORDER_STATUS_CHANGE webhook. */
export async function placeOrder(f: Fixture, input: Partial<SandboxOrderInput> & { items?: SandboxOrderInput["items"]; buyer?: string } = {}) {
  const orderId = input.orderId ?? nextOrderId();
  const v = f.variants[0];
  const order = await sandboxCreateOrder({
    shopId: "SHOP1",
    orderId,
    buyerId: input.buyer ?? input.buyerId ?? `buyer-${orderId}`,
    address: input.address ?? { name: "Test Buyer", line1: "10 Main St", city: "Austin", state: "TX", zip: "73301" },
    items: input.items ?? [{ lineItemId: `${orderId}-1`, skuId: v.tiktokSkuId!, sellerSku: v.sku, productId: "TTP-1", productName: v.title, priceCents: 1200 }],
    status: input.status,
    paid: input.paid,
    onHold: input.onHold,
    shippingFeeCents: input.shippingFeeCents ?? 0,
    taxCents: input.taxCents ?? 0,
    warehouseId: input.warehouseId,
    shipBySeconds: input.shipBySeconds,
  });
  await sendOrderWebhook(orderId, order.status, `n-${orderId}-${order.update_time}`);
  return order;
}

export async function sendOrderWebhook(orderId: string, status: string, notificationId?: string, type = 1) {
  const body = JSON.stringify({ type, tts_notification_id: notificationId ?? `n-${orderId}-${Math.random()}`, shop_id: "SHOP1", timestamp: Math.floor(clock.ms() / 1000), data: { order_id: orderId, order_status: status, update_time: Math.floor(clock.ms() / 1000) } });
  const sig = hmacSha256Hex("test_app_secret", "test_app_key" + body);
  return ingestTikTokWebhook(body, sig, { appKey: "test_app_key", appSecret: "test_app_secret" });
}

/** Runs jobs until the queue is idle, advancing virtual time to the next scheduled job if needed. */
export async function drain(opts: { maxAdvanceMs?: number; maxRounds?: number } = {}) {
  const limit = clock.ms() + (opts.maxAdvanceMs ?? 0);
  let total = 0;
  for (let round = 0; round < (opts.maxRounds ?? 200); round++) {
    const r = await runJobs({ maxJobs: 1000, budgetMs: 120_000 });
    total += r.processed;
    if (r.processed > 0) continue;
    const next = await prisma.job.findFirst({ where: { status: "PENDING" }, orderBy: { runAt: "asc" } });
    if (!next || next.runAt.getTime() > limit) break;
    clock.set(new Date(Math.max(clock.ms(), next.runAt.getTime())));
  }
  return total;
}

export async function balance(variantId: string, warehouseId: string) {
  return prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId, warehouseId } } });
}
