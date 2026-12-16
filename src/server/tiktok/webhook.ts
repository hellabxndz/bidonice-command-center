import { hmacSha256Hex, safeEqualHex } from "@/lib/crypto";

/**
 * Webhook signature: TikTok sends an `Authorization` header containing
 * hex(HMAC-SHA256(app_secret, app_key + raw_body)). Verify against the webhook overview doc.
 * Comparison is constant-time. The raw body must be used exactly as received.
 */
export function verifyTikTokWebhook(rawBody: string, signature: string | null, appKey: string, appSecret: string): boolean {
  if (!signature || !appKey || !appSecret) return false;
  const expected = hmacSha256Hex(appSecret, appKey + rawBody);
  return safeEqualHex(expected, signature.trim().toLowerCase());
}

/** Event type numbers (unverified — confirm in Partner Center > Webhooks). */
export const WEBHOOK_TYPES: Record<number, string> = {
  1: "ORDER_STATUS_CHANGE",
  2: "REVERSE_ORDER_STATUS_CHANGE",
  3: "RECIPIENT_ADDRESS_UPDATE",
  4: "PACKAGE_UPDATE",
  5: "PRODUCT_STATUS_CHANGE",
  6: "SELLER_DEAUTHORIZATION",
  7: "UPCOMING_AUTHORIZATION_EXPIRATION",
  11: "CANCELLATION_STATUS_CHANGE",
  12: "RETURN_STATUS_CHANGE",
};

export type TikTokWebhookPayload = {
  type: number;
  tts_notification_id?: string;
  shop_id?: string;
  timestamp?: number;
  data?: Record<string, unknown> & { order_id?: string; order_status?: string; update_time?: number; is_on_hold_order?: boolean; package_id?: string };
};
