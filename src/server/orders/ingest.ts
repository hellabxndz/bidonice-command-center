import { prisma, Prisma, type Tx } from "@/lib/db";
import { clock } from "@/lib/clock";
import { encryptJson, keyedHash } from "@/lib/crypto";
import { parseMoneyToCents } from "@/lib/money";
import { audit } from "@/lib/audit";
import { PermanentError, RetryableError } from "@/lib/errors";
import { baseInternalStatus, isFulfillmentEligible } from "./status";
import { unitCostAt, candidateWarehouses, releaseReservation, tryReserve } from "../inventory/reservations";
import { assignLinesToPackages, detachLineFromPackage } from "../fulfillment/consolidation";
import { gatewayForShop } from "../tiktok/gateway";
import { notify } from "../notifications/notify";
import { enqueue } from "../jobs/queue";
import type { TtsOrder } from "../tiktok/types";
import type { TikTokShop } from "@/generated/prisma/client";
import type { OrderInternalStatus } from "@/generated/prisma/enums";

export type ApplyResult = { outcome: "created" | "updated" | "stale" | "unchanged"; orderId?: string; internalStatus?: OrderInternalStatus };

/** Job handler: fetch the authoritative order from TikTok and apply it. */
export async function syncOrder(shopDbId: string, tiktokOrderId: string): Promise<ApplyResult> {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  const gw = gatewayForShop(shop);
  const [order] = await gw.getOrders([tiktokOrderId]);
  if (!order) throw new RetryableError(`Order ${tiktokOrderId} not yet visible via API`);
  return applyOrderSnapshot(shop, order);
}

function normalizeAddress(o: TtsOrder): string {
  const a = o.recipient_address;
  if (!a) return "";
  return [a.address_line1, a.address_line2, a.postal_code, a.region_code].map((s) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim()).join("|");
}

function stateOf(o: TtsOrder): string | null {
  return o.recipient_address?.district_info?.find((d) => /state|province/i.test(d.address_level_name ?? ""))?.address_name ?? null;
}

/**
 * Applies one authoritative order snapshot. Idempotent and safe under concurrency:
 *  - per-order advisory lock serializes concurrent processing of the same order
 *  - snapshots older than the stored update_time are ignored (out-of-order webhooks)
 *  - inventory is reserved only when TikTok reports the order eligible for fulfillment
 */
export async function applyOrderSnapshot(shop: TikTokShop, o: TtsOrder): Promise<ApplyResult> {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order:${o.id}`}))`;
      const existing = await tx.order.findUnique({ where: { tiktokOrderId: o.id }, include: { lines: { include: { reservation: true, package: true } } } });
      if (existing && o.update_time < existing.tiktokUpdateTime) return { outcome: "stale" as const, orderId: existing.id, internalStatus: existing.internalStatus, events: [] as PostCommit[] };
      if (existing && existing.internalStatus !== "NEEDS_ATTENTION" && o.update_time === existing.tiktokUpdateTime && o.status === existing.tiktokStatus && Boolean(o.is_on_hold_order) === existing.isOnHold) {
        return { outcome: "unchanged" as const, orderId: existing.id, internalStatus: existing.internalStatus, events: [] as PostCommit[] };
      }
      return upsertOrder(tx, shop, o, existing);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000, maxWait: 15_000 },
  );
  for (const e of result.events) await e();
  return { outcome: result.outcome, orderId: result.orderId, internalStatus: result.internalStatus };
}

type PostCommit = () => Promise<unknown>;
type Existing = Prisma.OrderGetPayload<{ include: { lines: { include: { reservation: true; package: true } } } }> | null;

async function upsertOrder(tx: Tx, shop: TikTokShop, o: TtsOrder, existing: Existing) {
  const events: PostCommit[] = [];
  const pay = o.payment ?? { currency: "USD" };
  const createdAt = new Date(o.create_time * 1000);
  const live = await tx.liveSession.findFirst({
    where: { startedAt: { lte: createdAt }, OR: [{ endedAt: null, status: "LIVE" }, { endedAt: { gte: createdAt } }] },
    orderBy: { startedAt: "desc" },
  });
  const tiktokProductIds = o.line_items.map((l) => l.product_id).filter(Boolean) as string[];
  const auctionProducts = tiktokProductIds.length
    ? await tx.product.count({ where: { tiktokProductId: { in: tiktokProductIds }, isAuctionTempListing: true } })
    : 0;
  const base = baseInternalStatus(o);

  const data = {
    tiktokStatus: o.status,
    isOnHold: Boolean(o.is_on_hold_order),
    tiktokUpdateTime: o.update_time,
    paidAt: o.paid_time ? new Date(o.paid_time * 1000) : null,
    shipByDeadline: o.rts_sla_time ? new Date(o.rts_sla_time * 1000) : null,
    shippingType: o.shipping_type ?? null,
    tiktokWarehouseId: o.warehouse_id ?? null,
    deliveryOptionId: o.delivery_option_id ?? null,
    currency: pay.currency ?? "USD",
    originalProductCents: parseMoneyToCents(pay.original_total_product_price),
    sellerDiscountCents: parseMoneyToCents(pay.seller_discount),
    platformDiscountCents: parseMoneyToCents(pay.platform_discount),
    shippingFeeCents: parseMoneyToCents(pay.shipping_fee),
    taxCents: parseMoneyToCents(pay.tax),
    totalCents: parseMoneyToCents(pay.total_amount),
    cancelReason: o.status === "CANCELLED" ? (o.cancel_reason ?? "Cancelled on TikTok") : null,
    ...(o.recipient_address ? { recipientEnc: encryptJson(o.recipient_address), recipientRegion: stateOf(o) } : {}),
  };

  const order = existing
    ? await tx.order.update({ where: { id: existing.id }, data: { ...data, internalStatus: existing.internalStatus } })
    : await tx.order.create({
        data: {
          ...data,
          shopId: shop.id,
          tiktokOrderId: o.id,
          tiktokCreateTime: o.create_time,
          createdAt,
          internalStatus: base,
          buyerKey: keyedHash(`${shop.shopId}|${o.user_id ?? o.id}|${normalizeAddress(o)}`),
          liveSessionId: live?.id ?? null,
          saleType: auctionProducts > 0 ? "AUCTION" : "FIXED_PRICE",
          isSimulated: shop.isMock,
        },
      });

  // ── Lines ──
  const unmapped: string[] = [];
  for (const li of o.line_items) {
    const byTikTokId = li.sku_id ? await tx.productVariant.findUnique({ where: { tiktokSkuId: li.sku_id } }) : null;
    const bySellerSku = li.seller_sku ? await tx.productVariant.findUnique({ where: { sku: li.seller_sku } }) : null;
    const prev = existing?.lines.find((l) => l.tiktokLineItemId === li.id);
    const conflicting = Boolean(byTikTokId && bySellerSku && byTikTokId.id !== bySellerSku.id);
    const variant = conflicting ? null : (byTikTokId ?? bySellerSku);
    const changedReservedSku = Boolean(prev?.reservation && prev.reservation.status !== "RELEASED" && variant?.id !== prev.variantId);
    if (!variant || changedReservedSku) unmapped.push(li.seller_sku ?? li.sku_id ?? li.id);
    const cancelled = o.status === "CANCELLED" || li.display_status === "CANCELLED";
    const lineData = {
      tiktokSkuId: li.sku_id ?? null,
      tiktokPackageId: li.package_id ?? null,
      sku: li.seller_sku ?? null,
      variantId: changedReservedSku ? prev!.variantId : variant?.id ?? null,
      productName: li.product_name.slice(0, 300),
      originalPriceCents: parseMoneyToCents(li.original_price),
      salePriceCents: parseMoneyToCents(li.sale_price),
      sellerDiscountCents: parseMoneyToCents(li.seller_discount),
      platformDiscountCents: parseMoneyToCents(li.platform_discount),
    };
    if (!prev) {
      await tx.orderLine.create({
        data: { ...lineData, orderId: order.id, tiktokLineItemId: li.id, quantity: 1, unitCostCents: variant ? variant.wholesaleCostCents + variant.importCostCents : 0, status: cancelled ? "CANCELLED" : "ACTIVE" },
      });
    } else {
      // Cost snapshot is kept from first sight; mapping can be filled in later.
      await tx.orderLine.update({
        where: { id: prev.id },
        data: { ...lineData, unitCostCents: prev.unitCostCents || (variant ? variant.wholesaleCostCents + variant.importCostCents : 0), status: cancelled ? "CANCELLED" : prev.status },
      });
    }
  }

  const lines = await tx.orderLine.findMany({ where: { orderId: order.id }, include: { reservation: true, package: true, variant: true } });

  // ── Cancellation (whole order or individual lines) ──
  for (const line of lines.filter((l) => l.status === "CANCELLED")) {
    await releaseReservation(tx, line.id, "Order/line cancelled on TikTok");
    if (line.packageId) {
      const outcome = await detachLineFromPackage(tx, line.id);
      if (outcome === "LABEL_ALREADY_PURCHASED") {
        events.push(() => notify({ type: "fulfillment.cancelled_after_label", severity: "CRITICAL", title: "Order cancelled after label purchase", body: `Order ${o.id} was cancelled but its package already has a label. The supplier has been told to stop. Follow TikTok's label void / cancellation process.`, entityType: "Order", entityId: order.id, dedupeKey: `cancel-after-label:${line.id}` }));
        events.push(() => enqueue("supplier.cancel", { packageId: line.packageId }, { idempotencyKey: `supplier.cancel:${line.packageId}` }));
      }
    }
  }

  let internal: OrderInternalStatus = base;
  let attention: string | null = null;

  if (base === "CANCELLED") {
    if (existing?.internalStatus !== "CANCELLED") {
      await tx.order.update({ where: { id: order.id }, data: { cancelledAt: clock.now() } });
      events.push(() => notify({ type: "order.cancelled", severity: "WARNING", title: "Order cancelled", body: `TikTok order ${o.id} was cancelled${o.cancel_reason ? `: ${o.cancel_reason}` : ""}. Inventory released.`, entityType: "Order", entityId: order.id, dedupeKey: `order-cancelled:${o.id}` }));
    }
  } else if (isFulfillmentEligible(o)) {
    if (unmapped.length) {
      internal = "NEEDS_ATTENTION";
      attention = `Unmapped SKU(s): ${unmapped.join(", ")}. Map them in Products before fulfillment.`;
    } else {
      // An explicit TikTok ship-from assignment is binding: never fall back to a random warehouse.
      // Real orders also require a warehouse belonging to the connected shop.
      const requiredWarehouse = o.warehouse_id ? await tx.warehouse.findUnique({ where: { tiktokWarehouseId: o.warehouse_id } }) : null;
      const shopWarehouse = !shop.isMock && o.warehouse_id
        ? await tx.tikTokWarehouse.findFirst({ where: { id: o.warehouse_id, shopId: shop.id } })
        : null;
      const unmappedWarehouse = Boolean(o.warehouse_id && !requiredWarehouse)
        || (!shop.isMock && (!requiredWarehouse || !shopWarehouse));
      const savepointNeeded = lines.filter((l) => l.status === "ACTIVE" && (!l.reservation || l.reservation.status === "RELEASED"));
      const reservedNow: string[] = [];
      let failed: string | null = unmappedWarehouse ? "TikTok warehouse unavailable or not mapped to this shop" : null;
      for (const line of savepointNeeded) {
        if (failed) break;
        const candidates = await candidateWarehouses(tx, line.variantId!, line.quantity, { requiredWarehouseId: requiredWarehouse?.id, preferredSupplierId: line.variant?.defaultSupplierId, live: !shop.isMock });
        let ok = false;
        for (const wh of candidates) {
          if (await tryReserve(tx, { orderLineId: line.id, variantId: line.variantId!, warehouseId: wh, quantity: line.quantity })) {
            ok = true;
            // Cost of the source this line was actually routed to (supplier price for dropship).
            await tx.orderLine.update({ where: { id: line.id }, data: { unitCostCents: await unitCostAt(tx, line.variantId!, wh) } });
            reservedNow.push(line.id);
            break;
          }
        }
        if (!ok) {
          failed = `${line.sku ?? line.id}${line.variant?.fulfillmentType === "DROPSHIP" ? " (dropship: not enough supplier stock)" : ""}`;
          break;
        }
      }
      if (failed) {
        // All-or-nothing per order: undo this pass's reservations so stock isn't stranded.
        for (const id of reservedNow) await releaseReservation(tx, id, "Rollback: order could not be fully reserved");
        internal = "NEEDS_ATTENTION";
        attention = `Insufficient inventory for ${failed}${requiredWarehouse ? ` at ${requiredWarehouse.name}` : ""} (oversell prevented).`;
        events.push(() => notify({ type: "inventory.oversell_prevented", severity: "CRITICAL", title: "Order could not be reserved", body: `TikTok order ${o.id}: ${attention}`, entityType: "Order", entityId: order.id, dedupeKey: `oversell:${o.id}` }));
      } else {
        const stillInFulfillment = existing && ["IN_FULFILLMENT", "SHIPPED", "DELIVERED", "COMPLETED"].includes(existing.internalStatus);
        internal = stillInFulfillment ? existing!.internalStatus : "READY_TO_FULFILL";
        await assignLinesToPackages(tx, order.id);
        if (!existing || existing.internalStatus !== "READY_TO_FULFILL") {
          events.push(() => notify({ type: "order.received", severity: "INFO", title: "New order ready to fulfill", body: `TikTok order ${o.id} (${lines.length} item${lines.length === 1 ? "" : "s"}) is paid and reserved.`, entityType: "Order", entityId: order.id, dedupeKey: `order-ready:${o.id}`, audience: ["OWNER", "MANAGER"] }));
        }
        for (const line of lines.filter((l) => l.variantId)) {
          events.push(() => checkLowStock(line.variantId!));
        }
      }
    }
  } else if (existing && ["SHIPPED", "DELIVERED", "COMPLETED"].includes(base)) {
    internal = base;
  } else if (existing && base === "IN_FULFILLMENT") {
    internal = "IN_FULFILLMENT";
  }

  await tx.order.update({
    where: { id: order.id },
    data: { internalStatus: internal, needsAttentionReason: attention, ...(internal === "DELIVERED" && !order.deliveredAt ? { deliveredAt: clock.now() } : {}) },
  });
  if (!existing) {
    await audit({ actorType: "WEBHOOK", action: "order.ingested", entityType: "Order", entityId: order.id, metadata: { tiktokOrderId: o.id, status: o.status, internal } }, tx);
  } else if (existing.internalStatus !== internal) {
    await audit({ actorType: "WEBHOOK", action: "order.status_changed", entityType: "Order", entityId: order.id, metadata: { from: existing.internalStatus, to: internal, tiktokStatus: o.status } }, tx);
  }
  return { outcome: existing ? ("updated" as const) : ("created" as const), orderId: order.id, internalStatus: internal, events };
}

export async function checkLowStock(variantId: string) {
  const v = await prisma.productVariant.findUnique({ where: { id: variantId }, include: { balances: true } });
  if (!v) return;
  const available = v.balances.reduce((a, b) => a + b.onHand - b.reserved, 0);
  if (available <= v.lowStockThreshold) {
    await notify({
      type: "inventory.low",
      severity: available <= 0 ? "CRITICAL" : "WARNING",
      title: available <= 0 ? `Sold out: ${v.sku}` : `Low inventory: ${v.sku}`,
      body: `${v.title} has ${available} ${v.fulfillmentType === "DROPSHIP" ? "supplier (dropship)" : "owned"} unit(s) available (threshold ${v.lowStockThreshold}).`,
      entityType: "ProductVariant",
      entityId: v.id,
      dedupeKey: `low-stock:${v.id}:${clock.now().toISOString().slice(0, 10)}:${available <= 0 ? "out" : "low"}`,
    });
  }
}

/** Scheduled safety net: catches any order whose webhook was missed or failed. */
export async function reconcileRecentOrders(shopDbId: string, lookbackSeconds = 3 * 3600) {
  const shop = await prisma.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
  if (["DEAUTHORIZED", "TOKEN_EXPIRED"].includes(shop.status)) throw new PermanentError(`Shop ${shop.shopName} not authorized`);
  const gw = gatewayForShop(shop);
  const to = Math.floor(clock.ms() / 1000) + 1;
  const from = to - lookbackSeconds;
  let pageToken: string | undefined;
  let queued = 0;
  do {
    const page = await gw.searchOrders({ updateTimeGe: from, updateTimeLt: to, pageToken });
    const ids = page.orders.map((x) => x.id);
    const known = await prisma.order.findMany({ where: { tiktokOrderId: { in: ids } }, select: { tiktokOrderId: true, tiktokUpdateTime: true, internalStatus: true } });
    const knownMap = new Map(known.map((k) => [k.tiktokOrderId, k]));
    for (const ord of page.orders) {
      const current = knownMap.get(ord.id);
      if (!current || current.tiktokUpdateTime < ord.update_time || current.internalStatus === "NEEDS_ATTENTION") {
        // Search results already contain the full order; apply directly (still idempotent).
        await applyOrderSnapshot(shop, ord);
        queued++;
      }
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return { applied: queued };
}
