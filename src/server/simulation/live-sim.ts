import { prisma } from "@/lib/db";
import { clock, MINUTE, HOUR, DAY } from "@/lib/clock";
import { hmacSha256Hex } from "@/lib/crypto";
import { applyBps, parseMoneyToCents, sumCents, allocate } from "@/lib/money";
import { runJobs } from "../jobs/runner";
import { scheduleTick } from "../jobs/schedule";
import { enqueue } from "../jobs/queue";
import { ingestTikTokWebhook } from "../webhooks/tiktok";
import { applyOrderSnapshot } from "../orders/ingest";
import { startLiveSession, endLiveSession } from "../live/sessions";
import { applySupplierAction } from "../suppliers/dispatch";
import { supplierFaults } from "../suppliers/adapter";
import { financialReport } from "../finance/reports";
import { setDropship, updateSupplierStock } from "../inventory/dropship";
import {
  sandboxControl, resetSandboxControl, sandboxCreateOrder, sandboxUpdateOrder, sandboxCancelOrder, sandboxCarrierScan, sandboxSettleOrder,
} from "../tiktok/sandbox";
import type { TtsOrder } from "../tiktok/types";

/**
 * SIMULATED 12-hour TikTok LIVE session with 240 sales. Everything runs against the sandbox
 * TikTok gateway in DEMO mode — no real API, no real labels, no real suppliers. This exercises
 * the production code paths (webhooks, queue, reservations, consolidation, labels, suppliers,
 * tracking, settlement, reporting) under injected faults, then checks invariants independently
 * against the sandbox's own records ("what TikTok knows").
 */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CATALOG = [
  { sku: "SIM-TB-3MM-7-SLV", title: "Tennis Bracelet 3mm 7in Silver (CZ)", wholesale: 100, importC: 15, packaging: 10, price: [900, 1500], stock: 80, weight: 20, weightPick: 6 },
  { sku: "SIM-TB-4MM-8-GLD", title: "Tennis Bracelet 4mm 8in Gold (CZ)", wholesale: 140, importC: 20, packaging: 10, price: [1200, 1900], stock: 70, weight: 25, weightPick: 5 },
  { sku: "SIM-TC-3MM-20-SLV", title: "Tennis Chain 3mm 20in Silver (CZ)", wholesale: 260, importC: 30, packaging: 15, price: [1800, 2900], stock: 50, weight: 40, weightPick: 4 },
  { sku: "SIM-CC-5MM-22-GLD", title: "Cuban Chain 5mm 22in Gold", wholesale: 380, importC: 40, packaging: 15, price: [2500, 3900], stock: 45, weight: 60, weightPick: 3 },
  { sku: "SIM-PD-CROSS-SLV", title: "Cross Pendant Silver (CZ)", wholesale: 180, importC: 20, packaging: 10, price: [1100, 1800], stock: 40, weight: 15, weightPick: 3 },
  // Deliberately under-stocked: demand will exceed owned inventory -> oversell protection.
  { sku: "SIM-RG-HOT-GLD", title: "Iced Ring Gold (CZ) — limited", wholesale: 120, importC: 15, packaging: 10, price: [1500, 2500], stock: 12, weight: 10, weightPick: 3 },
];
const SUPPLIER_FEES = { fulfillment: 125, shipping: 0, packaging: 20 };
const REFERRAL_BPS = 600;

export type SimCheck = { name: string; pass: boolean; detail: string };
export type SimReport = {
  seed: number;
  simulated: true;
  sales: number;
  orders: number;
  buyers: number;
  timeline: { liveStart: string; liveEnd: string; finishedAt: string };
  injected: Record<string, number>;
  outcomes: Record<string, number>;
  money: Record<string, number>;
  checks: SimCheck[];
  passed: boolean;
};

type Fate = "OK" | "UNPAID_NEVER_PAID" | "BUYER_CANCEL" | "HOLD_THEN_OK" | "CANCEL_AFTER_LABEL";

export async function runLiveSimulation(opts: { seed?: number; sales?: number; hours?: number; multiSupplier?: boolean; log?: (m: string) => void } = {}): Promise<SimReport> {
  const seed = opts.seed ?? 240_12;
  const SALES = opts.sales ?? 240;
  const HOURS = opts.hours ?? 12;
  const log = opts.log ?? (() => undefined);
  const multi = Boolean(opts.multiSupplier);
  const scale = Math.max(1, SALES / 240); // stock and buyers grow with volume; the "hot" SKU stays scarce
  const rng = mulberry32(seed);
  const T0 = new Date("2026-12-05T00:00:00Z");
  clock.set(T0);
  resetSandboxControl();
  sandboxControl.rng = mulberry32(seed + 1);
  supplierFaults.rng = mulberry32(seed + 2);

  // ── World setup ──
  const owner = (await prisma.user.findFirst({ where: { role: "OWNER" } })) ?? (await prisma.user.create({ data: { email: "sim-owner@bidonice.invalid", name: "Simulation Owner", role: "OWNER", passwordHash: "!" } }));
  const host = await prisma.user.create({ data: { email: `sim-host-${seed}@bidonice.invalid`, name: "Simulation Host", role: "LIVE_HOST", passwordHash: "!", hourlyRateCents: 2500 } });
  await prisma.automationSettings.upsert({ where: { id: "singleton" }, create: { id: "singleton", mode: "DEMO" }, update: { mode: "DEMO", paused: false, estReferralFeeBps: REFERRAL_BPS, estTransactionFeeBps: 0, consolidationEnabled: true, finalizeAfterLiveMinutes: 30 } });
  const shop = await prisma.tikTokShop.create({ data: { shopId: `SIMSHOP${seed}`, shopName: "SIMULATION Shop", isMock: true, status: "CONNECTED" } });
  const supplier = await prisma.supplier.create({ data: { name: "Simulated Supplier (not a real partner)", slug: `sim-supplier-${seed}`, integrationMethod: "PORTAL", integrationStatus: "SANDBOX", fulfillmentFeeCents: SUPPLIER_FEES.fulfillment, shippingFeeCents: SUPPLIER_FEES.shipping, packagingFeeCents: SUPPLIER_FEES.packaging } });
  const wh = await prisma.warehouse.create({ data: { supplierId: supplier.id, name: "Simulated US Warehouse", addressLine1: "0 Simulation Way", city: "Dallas", state: "TX", postalCode: "75001", isApprovedShipFrom: true, tiktokWarehouseId: `SIMWH${seed}` } });
  const product = await prisma.product.create({ data: { name: "Simulation catalog", category: "TENNIS_BRACELET", stoneType: "CZ" } });
  const variants: Array<(typeof CATALOG)[number] & { id: string; skuId: string }> = [];
  // Multi-supplier: a second supplier dropships two SKUs from its own US warehouse.
  const supplier2 = multi ? await prisma.supplier.create({ data: { name: "Simulated Supplier B (not a real partner)", slug: `sim-supplier-b-${seed}`, integrationMethod: "PORTAL", integrationStatus: "SANDBOX", fulfillmentFeeCents: SUPPLIER_FEES.fulfillment, shippingFeeCents: SUPPLIER_FEES.shipping, packagingFeeCents: SUPPLIER_FEES.packaging } }) : null;
  const wh2 = supplier2 ? await prisma.warehouse.create({ data: { supplierId: supplier2.id, name: "Simulated US Warehouse B", addressLine1: "1 Simulation Ave", city: "Columbus", state: "OH", postalCode: "43004", isApprovedShipFrom: true, tiktokWarehouseId: `SIMWHB${seed}` } }) : null;
  const dropshipIdx = new Set(multi ? [3, 4] : []);
  const dropshipItems: Array<{ catalogItemId: string; variantId: string; initial: number }> = [];
  for (const [i, c0] of CATALOG.entries()) {
    const c = { ...c0, stock: c0.sku === "SIM-RG-HOT-GLD" ? c0.stock : Math.round(c0.stock * scale) };
    const v = await prisma.productVariant.create({ data: { productId: product.id, sku: c.sku, tiktokSkuId: `SIMSKU${seed}-${i}`, title: c.title, wholesaleCostCents: c.wholesale, importCostCents: c.importC, packagingCostCents: c.packaging, listPriceCents: c.price[1], minSellPriceCents: c.price[0], weightGrams: c.weight, defaultSupplierId: supplier.id, lowStockThreshold: 5 } });
    if (dropshipIdx.has(i)) {
      // Supplier price = our landed unit cost, so the independent profit check stays exact.
      const item = await prisma.supplierCatalogItem.create({ data: { supplierId: supplier2!.id, supplierSku: `B-${c.sku}`, name: c.title, wholesaleCostCents: c.wholesale + c.importC } });
      await setDropship(owner.id, { variantId: v.id, catalogItemId: item.id, warehouseId: wh2!.id });
      await updateSupplierStock({ catalogItemId: item.id, quantity: c.stock, via: "FEED" });
      dropshipItems.push({ catalogItemId: item.id, variantId: v.id, initial: c.stock });
    } else {
      await prisma.inventoryBalance.create({ data: { variantId: v.id, warehouseId: wh.id, onHand: c.stock } });
    }
    variants.push({ ...c, id: v.id, skuId: v.tiktokSkuId! });
  }
  // The dropship supplier's feed refreshes hourly: its count = what it started with − what it has shipped.
  let lastFeedAt = clock.ms();
  const refreshSupplierFeed = async () => {
    if (!wh2 || clock.ms() - lastFeedAt < HOUR) return;
    lastFeedAt = clock.ms();
    for (const d of dropshipItems) {
      const b = await prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId: d.variantId, warehouseId: wh2.id } } });
      await updateSupplierStock({ catalogItemId: d.catalogItemId, quantity: d.initial - b.sold, via: "FEED" });
    }
  };

  // ── Generate the sales plan ──
  const buyers = Array.from({ length: Math.round(70 * scale) }, (_, i) => ({ id: `simbuyer-${seed}-${i}`, zip: String(10000 + Math.floor(rng() * 89999)), state: ["TX", "CA", "NY", "FL", "GA", "IL"][i % 6] }));
  const pickBuyer = () => buyers[Math.min(buyers.length - 1, Math.floor(buyers.length * rng() ** 2.2))]; // skewed: repeat buyers
  const pickVariant = () => {
    const total = variants.reduce((a, v) => a + v.weightPick, 0);
    let r = rng() * total;
    for (const v of variants) if ((r -= v.weightPick) < 0) return v;
    return variants[0];
  };
  type Planned = { orderId: string; at: number; buyer: (typeof buyers)[number]; items: Array<{ v: (typeof variants)[number]; price: number; discount: number }>; fate: Fate };
  const plan: Planned[] = [];
  let sales = 0;
  let n = 0;
  while (sales < SALES) {
    const size = Math.min(SALES - sales, rng() < 0.7 ? 1 : rng() < 0.67 ? 2 : 3);
    const items = Array.from({ length: size }, () => {
      const v = pickVariant();
      const price = v.price[0] + Math.round((rng() * (v.price[1] - v.price[0])) / 25) * 25;
      return { v, price, discount: rng() < 0.15 ? 100 : 0 };
    });
    const r = rng();
    const fate: Fate = r < 0.06 ? "UNPAID_NEVER_PAID" : r < 0.11 ? "BUYER_CANCEL" : r < 0.19 ? "HOLD_THEN_OK" : r < 0.2 ? "CANCEL_AFTER_LABEL" : "OK";
    plan.push({ orderId: `58${seed}${String(++n).padStart(5, "0")}`, at: T0.getTime() + Math.floor(rng() * HOURS * HOUR), buyer: pickBuyer(), items, fate });
    sales += size;
  }
  plan.sort((a, b) => a.at - b.at);
  const injected: Record<string, number> = { duplicateWebhooks: 0, staleSnapshots: 0, outageMinutes: 30, rateLimitRatePct: 3, labelTimeoutRatePct: 5, supplierErrorRatePct: 10, stalledShipments: 0, neverPickedUp: 0 };
  for (const p of plan) injected[p.fate] = (injected[p.fate] ?? 0) + 1;

  sandboxControl.rateLimitRate = 0.03;
  sandboxControl.labelTimeoutRate = 0.05;
  sandboxControl.ghostSuccessProbability = 0.5;
  supplierFaults.failRate = 0.1;

  const send = async (orderId: string, status: string, notif: string) => {
    const body = JSON.stringify({ type: 1, tts_notification_id: notif, shop_id: shop.shopId, timestamp: Math.floor(clock.ms() / 1000), data: { order_id: orderId, order_status: status } });
    const sig = hmacSha256Hex(process.env.TIKTOK_APP_SECRET ?? "", (process.env.TIKTOK_APP_KEY ?? "") + body);
    const r = await ingestTikTokWebhook(body, sig, { appKey: process.env.TIKTOK_APP_KEY ?? "", appSecret: process.env.TIKTOK_APP_SECRET ?? "" });
    if (r.status !== 200) throw new Error(`webhook rejected: ${r.status}`);
    if (rng() < 0.1) {
      await ingestTikTokWebhook(body, sig, { appKey: process.env.TIKTOK_APP_KEY ?? "", appSecret: process.env.TIKTOK_APP_SECRET ?? "" });
      injected.duplicateWebhooks++;
    }
  };

  const tick = async () => {
    await refreshSupplierFeed();
    await scheduleTick();
    await runJobs({ maxJobs: 2000, budgetMs: 300_000, batchSize: 25 });
  };

  // ── The LIVE (12 hours, 1-minute steps) ──
  const session = await startLiveSession(owner.id, { title: `SIMULATION — 12h LIVE (seed ${seed})`, hostUserId: host.id });
  await prisma.liveSession.update({ where: { id: session.id }, data: { isSimulated: true } });
  await prisma.timeEntry.create({ data: { userId: host.id, clockIn: T0, clockOut: new Date(T0.getTime() + HOURS * HOUR), hourlyRateCents: 2500, liveSessionId: session.id } });
  const followUps: Array<{ at: number; run: () => Promise<void> }> = [];
  let idx = 0;
  const outageAt = T0.getTime() + 5 * HOUR;
  for (let t = T0.getTime(); t <= T0.getTime() + HOURS * HOUR; t += MINUTE) {
    clock.set(new Date(t));
    if (t === outageAt) {
      sandboxControl.outageUntilMs = t + 30 * MINUTE;
      log("Injected 30-minute TikTok API outage");
    }
    while (idx < plan.length && plan[idx].at <= t) {
      const p = plan[idx++];
      const status = p.fate === "UNPAID_NEVER_PAID" ? "UNPAID" : "AWAITING_SHIPMENT";
      const o = await sandboxCreateOrder({
        shopId: shop.shopId,
        orderId: p.orderId,
        buyerId: p.buyer.id,
        address: { name: "Simulated Buyer", line1: `${p.buyer.zip} Sim St`, city: "Simcity", state: p.buyer.state, zip: p.buyer.zip },
        items: p.items.map((it, k) => ({ lineItemId: `${p.orderId}-${k + 1}`, skuId: it.v.skuId, sellerSku: it.v.sku, productName: it.v.title, priceCents: it.price, sellerDiscountCents: it.discount })),
        status,
        onHold: p.fate === "HOLD_THEN_OK" || p.fate === "BUYER_CANCEL",
        shippingFeeCents: rng() < 0.5 ? 0 : 399,
        taxCents: Math.round(p.items.reduce((a, i) => a + i.price, 0) * 0.0825),
        // Multi-supplier orders are split per supplier by BidOnIce, so no single assigned warehouse here.
        warehouseId: multi ? undefined : wh.tiktokWarehouseId!,
      });
      await send(p.orderId, o.status, `sim-${p.orderId}-0`);
      if (p.fate === "HOLD_THEN_OK") {
        followUps.push({ at: t + HOUR, run: async () => {
          const u = await sandboxUpdateOrder(p.orderId, { is_on_hold_order: false });
          await send(p.orderId, u.status, `sim-${p.orderId}-1`);
          // A delayed, older snapshot arrives afterwards (out-of-order delivery).
          await applyOrderSnapshot(shop, { ...(o as TtsOrder), update_time: o.update_time });
          injected.staleSnapshots++;
        } });
      }
      if (p.fate === "BUYER_CANCEL") followUps.push({ at: t + 20 * MINUTE, run: async () => { await sandboxCancelOrder(shop.shopId, p.orderId, "Buyer changed mind"); await send(p.orderId, "CANCELLED", `sim-${p.orderId}-c`); } });
      if (p.fate === "UNPAID_NEVER_PAID") followUps.push({ at: t + 2 * HOUR, run: async () => { await sandboxCancelOrder(shop.shopId, p.orderId, "Payment not completed"); await send(p.orderId, "CANCELLED", `sim-${p.orderId}-u`); } });
    }
    for (const fu of followUps.filter((x) => x.at <= t)) {
      await fu.run();
      followUps.splice(followUps.indexOf(fu), 1);
    }
    await tick();
  }
  const liveEnd = clock.now();
  await endLiveSession(owner.id, session.id);
  log(`LIVE ended at ${liveEnd.toISOString()} — ${plan.length} orders, ${sales} sales`);

  // ── After the LIVE: finalize packages, buy labels, dispatch ──
  for (let k = 0; k < 18; k++) {
    clock.advance(10 * MINUTE);
    for (const fu of followUps.filter((x) => x.at <= clock.ms())) {
      await fu.run();
      followUps.splice(followUps.indexOf(fu), 1);
    }
    await tick();
  }
  // Orders cancelled after their label was bought (rare, but must never ship).
  const cancelAfterLabel = plan.filter((p) => p.fate === "CANCEL_AFTER_LABEL");
  for (const p of cancelAfterLabel) {
    await sandboxCancelOrder(shop.shopId, p.orderId, "Cancelled by TikTok after label");
    await send(p.orderId, "CANCELLED", `sim-${p.orderId}-x`);
  }
  for (let k = 0; k < 12; k++) {
    clock.advance(10 * MINUTE);
    await tick();
  }
  sandboxControl.rateLimitRate = 0; // the fault phase is over; let retries settle
  for (let k = 0; k < 12; k++) {
    clock.advance(30 * MINUTE);
    await tick();
  }

  // ── Supplier works the portal queue; carriers scan ──
  const assignments = await prisma.fulfillmentAssignment.findMany({ where: { supplierId: { in: [supplier.id, ...(supplier2 ? [supplier2.id] : [])] }, status: "SENT" }, include: { package: true } });
  for (const a of assignments) {
    const actor = { supplierId: a.supplierId, via: "PORTAL" as const };
    await applySupplierAction(a.id, actor, "ACKNOWLEDGE");
    await applySupplierAction(a.id, actor, "START_PACKING");
    await applySupplierAction(a.id, actor, "PACKED");
    await applySupplierAction(a.id, actor, "HANDED_OFF");
  }
  clock.advance(4 * HOUR);
  const shippable = await prisma.package.findMany({ where: { liveSessionId: session.id, labelState: "PURCHASED", status: "AWAITING_COLLECTION" } });
  const stalled = new Set<string>();
  for (const p of shippable) {
    const r = rng();
    if (r < 0.02) {
      injected.neverPickedUp++;
      continue;
    }
    await sandboxCarrierScan(p.tiktokPackageId!, "PICKED_UP", "Accepted at origin facility (simulated)");
    if (r < 0.07) stalled.add(p.id);
  }
  injected.stalledShipments = stalled.size;
  for (let d = 0; d < 3; d++) {
    clock.advance(DAY);
    await enqueue("tracking.sweep", {});
    await tick();
  }
  for (const p of shippable) {
    if (stalled.has(p.id)) continue;
    const ev = await prisma.trackingEvent.count({ where: { packageId: p.id, status: "PICKED_UP" } });
    if (ev) await sandboxCarrierScan(p.tiktokPackageId!, "DELIVERED", "Delivered (simulated)");
  }
  for (let d = 0; d < 3; d++) {
    clock.advance(DAY);
    await enqueue("tracking.sweep", {});
    await enqueue("fulfillment.evaluate", {});
    await tick();
  }
  // ── Settlement ──
  const delivered = await prisma.order.findMany({ where: { shopId: shop.id, internalStatus: "DELIVERED" }, select: { tiktokOrderId: true } });
  for (const o of delivered) await sandboxSettleOrder(shop.shopId, o.tiktokOrderId, REFERRAL_BPS);
  await enqueue("finance.sync", { shopId: shop.id });
  for (let k = 0; k < 5; k++) {
    clock.advance(HOUR);
    await tick();
  }

  return verify({ seed, shop, wh, wh2, variants, plan, sales, session, injected, T0, liveEnd, stalled, cancelAfterLabel: cancelAfterLabel.map((p) => p.orderId) });
}

async function verify(ctx: {
  seed: number; shop: { id: string; shopId: string }; wh: { id: string }; wh2: { id: string } | null; variants: Array<(typeof CATALOG)[number] & { id: string; skuId: string }>; plan: Array<{ orderId: string; fate: Fate; items: unknown[] }>;
  sales: number; session: { id: string }; injected: Record<string, number>; T0: Date; liveEnd: Date; stalled: Set<string>; cancelAfterLabel: string[];
}): Promise<SimReport> {
  const checks: SimCheck[] = [];
  const check = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });

  const sandboxOrders = (await prisma.sandboxRecord.findMany({ where: { kind: "order" } })).map((r) => r.data as unknown as TtsOrder & { _shop: string }).filter((o) => o._shop === ctx.shop.shopId);
  const dbOrders = await prisma.order.findMany({ where: { shopId: ctx.shop.id }, include: { lines: { include: { reservation: true, package: true } } } });
  const pkgs = await prisma.package.findMany({ where: { shopId: ctx.shop.id }, include: { lines: true, labelAttempts: true } });

  // 1. Every TikTok order reached BidOnIce (recovery after outage / rate limits).
  check("All orders ingested after outages", dbOrders.length === sandboxOrders.length, `${dbOrders.length}/${sandboxOrders.length} orders in database`);

  // 2. No duplicate shipments: each line is in at most one labeled package, and every labeled line shipped once.
  const labeledLineIds = pkgs.filter((p) => p.labelState === "PURCHASED").flatMap((p) => p.lines.map((l) => l.id));
  check("No duplicate shipments", new Set(labeledLineIds).size === labeledLineIds.length, `${labeledLineIds.length} labeled lines, ${new Set(labeledLineIds).size} unique`);

  // 3. No duplicate label charges: TikTok (sandbox) charged exactly once per labeled package.
  const purchased = pkgs.filter((p) => p.labelState === "PURCHASED").length;
  const successAttempts = pkgs.flatMap((p) => p.labelAttempts).filter((a) => a.successMarker).length;
  check("No duplicate shipping label charges", sandboxControl.labelPurchases === purchased && successAttempts === purchased, `sandbox charged ${sandboxControl.labelPurchases} labels; ${purchased} packages labeled; ${successAttempts} successful attempts; ${pkgs.flatMap((p) => p.labelAttempts).filter((a) => a.state === "RECOVERED").length} recovered after timeout`);

  // 3b. Every labelled package can reach its supplier: TikTok package recorded and label PDF stored.
  const labelled = pkgs.filter((p) => p.labelState === "PURCHASED");
  const unusable = labelled.filter((p) => !p.tiktokPackageId || !p.labelStorageKey);
  check("Every label reaches its supplier", unusable.length === 0, `${labelled.length - unusable.length}/${labelled.length} labelled packages have their TikTok package and a stored label document`);

  // 4. No oversold inventory.
  const balances = await prisma.inventoryBalance.findMany({ where: { warehouseId: { in: [ctx.wh.id, ...(ctx.wh2 ? [ctx.wh2.id] : [])] } }, include: { variant: true } });
  const invOk = balances.every((b) => b.onHand >= 0 && b.reserved >= 0 && b.reserved <= b.onHand);
  const conservation = balances.every((b) => {
    const initial = ctx.variants.find((v) => v.id === b.variantId)!.stock;
    return b.onHand + b.sold === initial;
  });
  const hot = balances.find((b) => b.variant.sku === "SIM-RG-HOT-GLD")!;
  check("No oversold inventory", invOk && conservation && hot.onHand - hot.reserved >= 0, `constraints hold; units conserved (onHand + sold = purchased) for all ${balances.length} SKUs; limited SKU: ${hot.reserved + hot.sold} committed of ${ctx.variants.find((v) => v.sku === hot.variant.sku)!.stock}`);

  // 5. Cancelled / unpaid orders were never shipped.
  const cancelledShipped = dbOrders.filter((o) => o.internalStatus === "CANCELLED" && o.lines.some((l) => l.package && ["IN_TRANSIT", "DELIVERED"].includes(l.package.status)));
  const unpaidReserved = dbOrders.filter((o) => ["AWAITING_PAYMENT", "ON_HOLD"].includes(o.internalStatus) && o.lines.some((l) => l.reservation?.status === "ACTIVE"));
  check("No cancelled or unpaid order fulfilled", cancelledShipped.length === 0 && unpaidReserved.length === 0, `${cancelledShipped.length} cancelled orders shipped; ${unpaidReserved.length} unpaid/on-hold orders holding stock`);
  const calPkgs = pkgs.filter((p) => p.lines.some((l) => dbOrders.find((o) => o.id === l.orderId && ctx.cancelAfterLabel.includes(o.tiktokOrderId))));
  check("Cancel-after-label packages stopped", calPkgs.every((p) => p.status === "EXCEPTION" || p.labelState !== "PURCHASED"), `${calPkgs.length} package(s) held in EXCEPTION for TikTok void process`);

  // 6. Failed orders clearly visible.
  const attention = dbOrders.filter((o) => o.internalStatus === "NEEDS_ATTENTION");
  const attentionNotified = await prisma.notification.count({ where: { type: "inventory.oversell_prevented", entityId: { in: attention.map((o) => o.id) } } });
  check("Failed orders clearly visible", attention.every((o) => o.needsAttentionReason) && attentionNotified === attention.length, `${attention.length} order(s) NEEDS_ATTENTION with reason + critical alert (oversell prevented on limited SKU)`);

  // 7. Accurate sales totals: recompute from TikTok's own records (independent of DB arithmetic).
  const fulfilledIds = new Set(dbOrders.filter((o) => !["CANCELLED", "NEEDS_ATTENTION", "AWAITING_PAYMENT", "ON_HOLD"].includes(o.internalStatus)).map((o) => o.tiktokOrderId));
  const truthOrders = sandboxOrders.filter((o) => fulfilledIds.has(o.id));
  const truthRevenue = sumCents(truthOrders.map((o) => parseMoneyToCents(o.payment.original_total_product_price) - parseMoneyToCents(o.payment.seller_discount) + parseMoneyToCents(o.payment.shipping_fee)));
  const truthTax = sumCents(truthOrders.map((o) => parseMoneyToCents(o.payment.tax)));
  const truthUnits = truthOrders.reduce((a, o) => a + o.line_items.length, 0);
  const rep = await financialReport(new Date(ctx.T0.getTime() - DAY), new Date(ctx.T0.getTime() + 30 * DAY), "simulated");
  const repRevenue = rep.totals.netProductRevenue + rep.totals.customerShipping;
  check("Accurate sales totals", repRevenue === truthRevenue && rep.totals.units === truthUnits && rep.totals.taxExcluded === truthTax, `revenue ${repRevenue} vs TikTok ${truthRevenue} cents; units ${rep.totals.units} vs ${truthUnits}; tax excluded ${rep.totals.taxExcluded} vs ${truthTax}`);

  // 8. Accurate profit: independent recomputation from TikTok records + catalog + sandbox label charges.
  const labelCostByTtPkg = new Map((await prisma.sandboxRecord.findMany({ where: { kind: "package" } })).map((r) => [r.key, (r.data as { labelCostCents: number }).labelCostCents]));
  let expectedEst = 0;
  const truthCostOf = (sku: string) => ctx.variants.find((v) => v.sku === sku)!;
  const pkgAlloc = new Map<string, number>();
  for (const p of pkgs.filter((x) => x.labelState === "PURCHASED")) {
    const byOrder = new Map<string, number>();
    for (const l of p.lines) byOrder.set(l.orderId, (byOrder.get(l.orderId) ?? 0) + 1);
    const ids = [...byOrder.keys()].sort();
    const w = ids.map((i) => byOrder.get(i)!);
    const label = allocate(labelCostByTtPkg.get(p.tiktokPackageId!) ?? 0, w);
    const fees = allocate(p.status === "CANCELLED" ? 0 : SUPPLIER_FEES.fulfillment + SUPPLIER_FEES.shipping, w);
    const pack = allocate(p.status === "CANCELLED" ? 0 : SUPPLIER_FEES.packaging, w);
    ids.forEach((id, i) => pkgAlloc.set(id, (pkgAlloc.get(id) ?? 0) + label[i] + fees[i] + pack[i]));
  }
  for (const o of truthOrders) {
    const db = dbOrders.find((x) => x.tiktokOrderId === o.id)!;
    const rev = parseMoneyToCents(o.payment.original_total_product_price) - parseMoneyToCents(o.payment.seller_discount) + parseMoneyToCents(o.payment.shipping_fee);
    const cogs = sumCents(o.line_items.map((l) => { const c = truthCostOf(l.seller_sku!); return c.wholesale + c.importC + c.packaging; }));
    expectedEst += rev - cogs - applyBps(rev, REFERRAL_BPS) - (pkgAlloc.get(db.id) ?? 0);
  }
  check("Accurate estimated profit", rep.totals.estimatedProfit === expectedEst, `report ${rep.totals.estimatedProfit} vs independent ${expectedEst} cents`);

  const txns = await prisma.sandboxRecord.findMany({ where: { kind: "order_txn" } });
  const settledTruth = new Map(txns.map((t) => [t.key, parseMoneyToCents((t.data as Array<{ settlement_amount: string }>)[0].settlement_amount)]));
  let expectedRealized = 0;
  for (const o of truthOrders.filter((x) => settledTruth.has(x.id))) {
    const db = dbOrders.find((x) => x.tiktokOrderId === o.id)!;
    const cogs = sumCents(o.line_items.map((l) => { const c = truthCostOf(l.seller_sku!); return c.wholesale + c.importC + c.packaging; }));
    const labelInSettlement = 0; // sandbox settlement already deducted the label
    const pkgShare = (pkgAlloc.get(db.id) ?? 0);
    // Remove the label part of the allocation (deducted by TikTok in settlement).
    const labelShare = pkgs.filter((p) => p.labelState === "PURCHASED" && p.lines.some((l) => l.orderId === db.id)).reduce((a, p) => {
      const byOrder = new Map<string, number>();
      for (const l of p.lines) byOrder.set(l.orderId, (byOrder.get(l.orderId) ?? 0) + 1);
      const ids = [...byOrder.keys()].sort();
      return a + allocate(labelCostByTtPkg.get(p.tiktokPackageId!) ?? 0, ids.map((i) => byOrder.get(i)!))[ids.indexOf(db.id)];
    }, 0);
    expectedRealized += settledTruth.get(o.id)! - cogs - (pkgShare - labelShare) - labelInSettlement;
  }
  check("Accurate settled (realized) profit", rep.totals.realizedProfit === expectedRealized && rep.totals.settledOrders === settledTruth.size, `report ${rep.totals.realizedProfit} vs independent ${expectedRealized} cents over ${rep.totals.settledOrders} settled orders`);

  // 9. Reliable recovery: nothing stuck in the queue except clearly parked/dead items, all visible.
  const dead = await prisma.job.count({ where: { status: "DEAD" } });
  const running = await prisma.job.count({ where: { status: "RUNNING" } });
  check("Reliable recovery after temporary outages", running === 0 && dead === 0, `${running} jobs stuck running, ${dead} dead-lettered`);

  // 10. Shipping status is driven by carrier scans only.
  const shippedWithoutScan = pkgs.filter((p) => p.status === "IN_TRANSIT" || p.status === "DELIVERED").length;
  const withMovement = await prisma.package.count({ where: { shopId: ctx.shop.id, trackingEvents: { some: { status: { in: ["PICKED_UP", "IN_TRANSIT", "DELIVERED"] } } } } });
  const delayed = pkgs.filter((p) => ["DELAYED", "LOST"].includes(p.status)).length;
  check("Shipment status only from carrier scans", shippedWithoutScan <= withMovement, `${shippedWithoutScan} packages in transit/delivered; ${withMovement} have carrier scans; ${delayed} flagged delayed/lost`);

  const outcomes: Record<string, number> = {};
  for (const o of dbOrders) outcomes[o.internalStatus] = (outcomes[o.internalStatus] ?? 0) + 1;
  const pkgOutcomes: Record<string, number> = {};
  for (const p of pkgs) pkgOutcomes[`package:${p.status}`] = (pkgOutcomes[`package:${p.status}`] ?? 0) + 1;
  const multi = pkgs.filter((p) => p.lines.length > 1 && p.labelState === "PURCHASED").length;

  return {
    seed: ctx.seed,
    simulated: true,
    sales: ctx.sales,
    orders: ctx.plan.length,
    buyers: new Set(dbOrders.map((o) => o.buyerKey)).size,
    timeline: { liveStart: ctx.T0.toISOString(), liveEnd: ctx.liveEnd.toISOString(), finishedAt: clock.now().toISOString() },
    injected: { ...ctx.injected, labelTimeoutsObserved: pkgs.flatMap((p) => p.labelAttempts).filter((a) => a.state === "RECOVERED" || (a.state === "FAILED" && (a.error ?? "").includes("verified"))).length },
    outcomes: { ...outcomes, ...pkgOutcomes, consolidatedMultiItemPackages: multi, labelsPurchased: purchased },
    money: {
      grossProductSalesCents: rep.totals.grossProductSales,
      netRevenueCents: repRevenue,
      taxExcludedCents: rep.totals.taxExcluded,
      productCostCents: rep.totals.productCost,
      labelCostCents: rep.totals.labelCost,
      estPlatformFeesCents: rep.totals.estPlatformFees,
      estimatedProfitCents: rep.totals.estimatedProfit,
      realizedProfitCents: rep.totals.realizedProfit,
      settledOrders: rep.totals.settledOrders,
      laborCostCents: rep.expenses.find((e) => e.category.startsWith("LABOR"))?.cents ?? 0,
    },
    checks,
    passed: checks.every((c) => c.pass),
  };
}
