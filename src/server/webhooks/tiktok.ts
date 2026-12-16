import { prisma, Prisma } from "@/lib/db";
import { sha256Hex } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { clock } from "@/lib/clock";
import { verifyTikTokWebhook, WEBHOOK_TYPES, type TikTokWebhookPayload } from "../tiktok/webhook";
import { enqueue } from "../jobs/queue";
import { notify } from "../notifications/notify";

export type IngestResult = { status: 200 | 400 | 401; body: { ok: boolean; duplicate?: boolean; error?: string } };

/**
 * Receives a TikTok webhook: verify signature, de-duplicate, persist, enqueue. The handler does
 * no business logic inline so TikTok always gets a fast 2xx; processing is durable via the queue.
 */
export async function ingestTikTokWebhook(rawBody: string, signature: string | null, creds: { appKey: string; appSecret: string }): Promise<IngestResult> {
  if (!verifyTikTokWebhook(rawBody, signature, creds.appKey, creds.appSecret)) {
    await audit({ actorType: "WEBHOOK", action: "webhook.signature_invalid", metadata: { bytes: rawBody.length } });
    return { status: 401, body: { ok: false, error: "invalid signature" } };
  }
  let payload: TikTokWebhookPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { ok: false, error: "invalid json" } };
  }
  if (typeof payload.type !== "number") return { status: 400, body: { ok: false, error: "missing type" } };
  const dedupeKey = payload.tts_notification_id ?? sha256Hex(rawBody);
  const eventType = WEBHOOK_TYPES[payload.type] ?? `TYPE_${payload.type}`;
  try {
    await prisma.$transaction(async (tx) => {
      const ev = await tx.webhookEvent.create({ data: { source: "TIKTOK", dedupeKey, eventType, shopId: payload.shop_id ?? null, payload: payload as unknown as Prisma.InputJsonValue } });
      await enqueue("tiktok.webhook", { eventId: ev.id }, { priority: 20 }, tx);
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { status: 200, body: { ok: true, duplicate: true } };
    throw e;
  }
  return { status: 200, body: { ok: true } };
}

/** Job: turns a stored webhook into work. Order events always trigger a fresh authoritative fetch. */
export async function processTikTokWebhook(eventId: string) {
  const ev = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: eventId } });
  if (ev.status === "PROCESSED" || ev.status === "IGNORED") return;
  const p = ev.payload as unknown as TikTokWebhookPayload;
  const shop = p.shop_id ? await prisma.tikTokShop.findUnique({ where: { shopId: String(p.shop_id) } }) : null;
  const mark = (status: "PROCESSED" | "IGNORED", error?: string) => prisma.webhookEvent.update({ where: { id: ev.id }, data: { status, processedAt: clock.now(), error } });
  if (!shop) return mark("IGNORED", "Unknown shop");
  const orderId = p.data?.order_id ? String(p.data.order_id) : null;
  switch (ev.eventType) {
    case "ORDER_STATUS_CHANGE":
    case "RECIPIENT_ADDRESS_UPDATE":
    case "CANCELLATION_STATUS_CHANGE":
    case "REVERSE_ORDER_STATUS_CHANGE":
    case "RETURN_STATUS_CHANGE":
      if (!orderId) return mark("IGNORED", "No order id");
      // Coalesces bursts: while a sync for this order is pending, further events are no-ops.
      await enqueue("order.sync", { shopId: shop.id, orderId }, { idempotencyKey: `order.sync:${orderId}`, priority: 30 });
      if (ev.eventType === "CANCELLATION_STATUS_CHANGE" || ev.eventType === "RETURN_STATUS_CHANGE" || ev.eventType === "REVERSE_ORDER_STATUS_CHANGE") {
        await enqueue("aftersales.sync", { shopId: shop.id }, { idempotencyKey: `aftersales.sync:${shop.id}`, delayMs: 5_000 });
      }
      break;
    case "PACKAGE_UPDATE": {
      const pkgId = p.data?.package_id ? String(p.data.package_id) : null;
      const pkg = pkgId ? await prisma.package.findUnique({ where: { tiktokPackageId: pkgId } }) : null;
      if (pkg) await enqueue("tracking.sync", { packageId: pkg.id }, { idempotencyKey: `tracking.sync:${pkg.id}` });
      if (orderId) await enqueue("order.sync", { shopId: shop.id, orderId }, { idempotencyKey: `order.sync:${orderId}` });
      break;
    }
    case "PRODUCT_STATUS_CHANGE":
      await enqueue("tiktok.products.sync", { shopId: shop.id }, { idempotencyKey: `products.sync:${shop.id}`, delayMs: 30_000 });
      break;
    case "SELLER_DEAUTHORIZATION":
      await prisma.tikTokShop.update({ where: { id: shop.id }, data: { status: "DEAUTHORIZED", accessTokenEnc: null, refreshTokenEnc: null } });
      await notify({ type: "integration.deauthorized", severity: "CRITICAL", title: "TikTok shop deauthorized", body: `${shop.shopName} revoked access. Order processing for this shop has stopped.`, audience: ["OWNER"] });
      break;
    case "UPCOMING_AUTHORIZATION_EXPIRATION":
      await notify({ type: "integration.token_expiring", severity: "WARNING", title: "TikTok authorization expiring", body: `Re-authorize ${shop.shopName} in Settings > Integrations.`, audience: ["OWNER"], dedupeKey: `auth-expiring:${shop.id}:${clock.now().toISOString().slice(0, 10)}` });
      break;
    default:
      return mark("IGNORED", "Unhandled event type");
  }
  await mark("PROCESSED");
}
