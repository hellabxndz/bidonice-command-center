import { createHmac, timingSafeEqual } from "node:crypto";
import { clock, DAY } from "@/lib/clock";
import { parseMoneyToCents } from "@/lib/money";
import { PermanentError, RateLimitedError, RetryableError } from "@/lib/errors";
import type { Capability, CapabilityState, ConnectorContext, RemoteOrderStatus, SupplierConnector } from "./types";

/**
 * CJdropshipping (API 2.0). Built ONLY from CJ's official developer documentation
 * (developers.cjdropshipping.com, read Dec 2026). Every capability is "documented_untested" until it
 * has been exercised against a real CJ account; this connector never marks itself connected.
 *
 * Verified from the docs:
 *  - Base https://developers.cjdropshipping.com/api2.0/v1 ; header CJ-Access-Token on every call.
 *  - POST /authentication/getAccessToken {apiKey} → accessToken (180 days), refreshToken;
 *    POST /authentication/refreshAccessToken {refreshToken}.
 *  - Response envelope { code, result, message, data, requestId }.
 *  - GET /product/stock/queryBySku?sku= (per-warehouse stock with countryCode);
 *    GET /product/query?variantSku= (variants[].variantSellPrice, USD).
 *  - POST /shopping/order/createOrderV3 creates an order and NEVER pays. A duplicate orderNumber
 *    returns the existing order (idempotent). TikTok labels: platform "tiktok_us"/"tiktok_us_cross"
 *    with shopLogisticsType 1 (requires storageId) — the warehouse waits for the uploaded waybill.
 *  - GET /shopping/order/getOrderDetail?orderId= ; statuses CREATED, IN_CART, UNPAID, UNSHIPPED,
 *    SHIPPED, DELIVERED, CANCELLED, TRASH.
 *  - Webhook signature: header "sign" = Base64(HMAC-SHA256(key = openId, message = raw body)).
 *  - Limits: per-user QPS by level (level 0–1: 1 req/s), daily points (stock/price queries 10 each).
 *  - Errors: 1600001 invalid/expired token, 1600005 wrong API key, 1600200/1600201/429 rate or quota,
 *    1604000 insufficient balance, 1600014 account suspended, 1603003 duplicate order closed.
 * From a summary of truncated doc pages (marked, re-check during onboarding):
 *  - POST /shopping/order/uploadWaybillInfo (multipart: orderId, cjOrderId, cjShippingCompanyName,
 *    trackNumber, waybillFile) — only after the CJ order is paid.
 *  - POST /shopping/order/cancel {cjOrderId} — unpaid orders only; DELETE /shopping/order/deleteOrder
 *    for CREATED/IN_CART.
 * Deliberately NOT implemented: paying CJ orders. Paying spends your CJ balance and stays your decision.
 */
export const CJ_BASE = "https://developers.cjdropshipping.com/api2.0/v1";

type Envelope<T> = { code?: number; result?: boolean; message?: string; data?: T; requestId?: string };
type TokenState = { accessToken?: string; accessTokenExpiresAt?: number; refreshToken?: string; refreshTokenExpiresAt?: number; openId?: string };

let lastCallAt = 0;
/** Conservative pacing: CJ's lowest account level allows 1 request per second. */
async function pace() {
  const wait = lastCallAt + 1100 - Date.now();
  if (wait > 0 && process.env.NODE_ENV !== "test") await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
}

function classify(code: number | undefined, status: number, message: string): Error {
  if (status === 429 || code === 429 || code === 1600200 || code === 1600201) return new RateLimitedError(`CJ rate or daily points limit: ${message}`, 60_000);
  if (code === 1600005 || code === 1600004 || code === 1600006 || code === 1600008) return new PermanentError(`CJ rejected the API key/account (${code}): ${message}`);
  if (code === 1600014) return new PermanentError("CJ API access is suspended for this account (no transactions in 30 days) — reactivate it on CJ's API page");
  if (code === 1604000) return new PermanentError("CJ balance is insufficient");
  if (status >= 500 || code === 1600000 || code === 1600301) return new RetryableError(`CJ temporarily unavailable (${code ?? status}): ${message}`);
  return new PermanentError(`CJ error ${code ?? status}: ${message}`);
}

async function raw<T>(path: string, init: { method: "GET" | "POST" | "DELETE"; token?: string; body?: unknown; form?: FormData }): Promise<{ status: number; env: Envelope<T> }> {
  await pace();
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.token) headers["CJ-Access-Token"] = init.token;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(`${CJ_BASE}${path}`, { method: init.method, headers, body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined), signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new RetryableError("CJ did not respond");
  }
  const env = (await res.json().catch(() => ({}))) as Envelope<T>;
  return { status: res.status, env };
}

async function token(ctx: ConnectorContext, force = false): Promise<string> {
  const st = ctx.state as TokenState;
  const now = clock.ms();
  if (!force && st.accessToken && (st.accessTokenExpiresAt ?? 0) - now > DAY) return st.accessToken;
  if (!force && st.refreshToken && (st.refreshTokenExpiresAt ?? 0) - now > DAY) {
    const r = await raw<{ accessToken: string; accessTokenExpiryDate: string; refreshToken: string; refreshTokenExpiryDate: string }>("/authentication/refreshAccessToken", { method: "POST", body: { refreshToken: st.refreshToken } });
    if (r.env.result && r.env.data?.accessToken) return save(ctx, r.env.data, st.openId);
  }
  const apiKey = ctx.config.apiKey;
  if (!apiKey) throw new PermanentError("CJ API key is not configured");
  const r = await raw<{ accessToken: string; accessTokenExpiryDate: string; refreshToken: string; refreshTokenExpiryDate: string; openId?: string | number }>("/authentication/getAccessToken", { method: "POST", body: { apiKey } });
  if (!r.env.result || !r.env.data?.accessToken) throw classify(r.env.code, r.status, r.env.message ?? "authentication failed");
  return save(ctx, r.env.data, r.env.data.openId !== undefined ? String(r.env.data.openId) : st.openId);
}

async function save(ctx: ConnectorContext, d: { accessToken: string; accessTokenExpiryDate: string; refreshToken: string; refreshTokenExpiryDate: string }, openId?: string) {
  const parse = (v: string, fallbackDays: number) => (Number.isFinite(Date.parse(v)) ? Date.parse(v) : clock.ms() + fallbackDays * DAY);
  const next: TokenState = { accessToken: d.accessToken, accessTokenExpiresAt: parse(d.accessTokenExpiryDate, 170), refreshToken: d.refreshToken, refreshTokenExpiresAt: parse(d.refreshTokenExpiryDate, 170), openId };
  await ctx.saveState(next as Record<string, unknown>);
  ctx.state = next as Record<string, unknown>;
  return d.accessToken;
}

/** Authenticated call; on an invalid/expired token it re-authenticates once. */
async function call<T>(ctx: ConnectorContext, path: string, init: { method: "GET" | "POST" | "DELETE"; body?: unknown; form?: FormData }): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await raw<T>(path, { ...init, token: await token(ctx, attempt > 0) });
    if (r.env.result === true || (r.env.code === 200 && r.env.result !== false)) return r.env.data as T;
    if ((r.env.code === 1600001 || r.env.code === 1600002 || r.status === 401) && attempt === 0) continue;
    throw classify(r.env.code, r.status, r.env.message ?? "request failed");
  }
  throw new PermanentError("CJ authentication failed");
}

/** Sum of stock in US warehouses from a queryBySku response (shapes vary between doc sections). */
export function usStockFrom(data: unknown): number | null {
  const lists: unknown[][] = [];
  const d = data as Record<string, unknown> | unknown[] | null;
  if (Array.isArray(d)) lists.push(d);
  else if (d && typeof d === "object") {
    if (Array.isArray(d.inventories)) lists.push(d.inventories as unknown[]);
    if (Array.isArray(d.variantInventories)) lists.push((d.variantInventories as Array<{ inventory?: unknown[] }>).flatMap((v) => v.inventory ?? []));
  }
  const rows = lists.find((l) => l.length > 0);
  if (!rows) return null;
  let total = 0;
  let seen = false;
  for (const r of rows as Array<Record<string, unknown>>) {
    if (String(r.countryCode ?? "").toUpperCase() !== "US") continue; // only US stock can serve TikTok US orders
    const n = Number(r.totalInventoryNum ?? r.totalInventory ?? 0);
    if (Number.isFinite(n)) { total += Math.max(0, Math.floor(n)); seen = true; }
  }
  return seen ? total : 0;
}

function mapStatus(s: string): RemoteOrderStatus["phase"] {
  const v = s.toUpperCase();
  if (["CREATED", "IN_CART", "UNPAID"].includes(v)) return "AWAITING_PAYMENT";
  if (["UNSHIPPED", "PENDING", "PROCESSING"].includes(v)) return "PROCESSING";
  if (["SHIPPED", "DELIVERED"].includes(v)) return "SHIPPED";
  if (["CANCELLED", "TRASH"].includes(v)) return "CANCELLED";
  return "UNKNOWN";
}

const STATE_OF = (r: { district_info?: Array<{ address_level_name?: string; address_name?: string }> }, level: RegExp) => r.district_info?.find((d) => level.test(d.address_level_name ?? ""))?.address_name ?? "";

export const cjConnector: SupplierConnector = {
  key: "cjdropshipping",
  label: "CJdropshipping (API 2.0)",
  description: "Inventory (US warehouses), prices, order creation without payment, status, TikTok label upload, cancellation and signed webhooks — from CJ's official API docs, untested until verified with your CJ account.",
  configFields: [
    { name: "apiKey", label: "CJ API key", secret: true, required: true, help: "CJ → Account → API (generate API key). Stored encrypted." },
    { name: "storageId", label: "CJ US warehouse storage ID", required: true, help: "Required for TikTok platform-logistics orders; cannot be changed per order once set." },
    { name: "platform", label: "Store platform", placeholder: "tiktok_us", help: "CJ platform value for TikTok Shop US (docs list tiktok_us and tiktok_us_cross)." },
    { name: "logisticName", label: "Logistics name", required: true, help: "Required by createOrderV3; use the value CJ shows for platform logistics from your US warehouse." },
    { name: "carrierName", label: "Carrier name for label upload", placeholder: "USPS", help: "cjShippingCompanyName for the TikTok label (from CJ's logisticsBrandList)." },
    { name: "sandbox", label: "CJ sandbox orders (1 = yes)", placeholder: "1", help: "isSandbox=1: simulated payment and logistics on CJ's side." },
  ],
  capabilities(): Record<Capability, CapabilityState> {
    return {
      products: "documented_untested",
      inventory: "documented_untested",
      costs: "documented_untested",
      orderSubmit: "documented_untested",
      orderAck: "documented_untested",
      labelTransfer: "documented_untested",
      tracking: "supported", // the TikTok label's carrier scans come from TikTok
      cancel: "documented_untested",
      statusUpdates: "documented_untested",
    };
  },

  async verifyConnection(ctx) {
    await token(ctx, true);
    return { ok: true, message: "CJ accepted the API key and issued an access token." };
  },

  async fetchInventory(ctx, skus) {
    const out = new Map<string, number>();
    for (const sku of skus) {
      const data = await call<unknown>(ctx, `/product/stock/queryBySku?sku=${encodeURIComponent(sku)}`, { method: "GET" });
      const n = usStockFrom(data);
      if (n !== null) out.set(sku, n);
    }
    return out;
  },

  async fetchCosts(ctx, skus) {
    const rows = [];
    for (const sku of skus) {
      const data = await call<{ variants?: Array<{ variantSku?: string; variantSellPrice?: string | number }>; productNameEn?: string }>(ctx, `/product/query?variantSku=${encodeURIComponent(sku)}`, { method: "GET" });
      const v = data?.variants?.find((x) => x.variantSku === sku);
      if (v?.variantSellPrice !== undefined) rows.push({ supplierSku: sku, name: data.productNameEn, wholesaleCostCents: parseMoneyToCents(String(v.variantSellPrice)) });
    }
    return rows;
  },

  async submitOrder(ctx, { payload, recipient }) {
    if (!recipient?.address_line1 || !recipient.name) throw new PermanentError("CJ needs the recipient's name and address, which this order does not have");
    for (const k of ["storageId", "logisticName"]) if (!ctx.config[k]) throw new PermanentError(`CJ connector setting "${k}" is required`);
    const missingSku = payload.items.find((i) => !i.supplierSku);
    if (missingSku) throw new PermanentError(`SKU ${missingSku.sku} has no CJ variant SKU for this supplier`);
    const body = {
      orderNumber: `BOI-${payload.assignmentId}`, // idempotent: CJ returns the existing order for a repeated number
      shippingCountryCode: "US",
      shippingCountry: "United States",
      shippingProvince: STATE_OF(recipient, /state|province/i),
      shippingCity: STATE_OF(recipient, /city/i),
      shippingZip: recipient.postal_code ?? "",
      shippingAddress: recipient.address_line1,
      shippingAddress2: recipient.address_line2 ?? "",
      shippingCustomerName: recipient.name,
      shippingPhone: recipient.phone_number ?? "",
      fromCountryCode: "US",
      logisticName: ctx.config.logisticName,
      platform: ctx.config.platform || "tiktok_us",
      shopLogisticsType: 1,
      storageId: ctx.config.storageId,
      remark: `BidOnIce package ${payload.packageRef}`,
      ...(ctx.config.sandbox === "1" || payload.simulated ? { isSandbox: 1 } : {}),
      products: payload.items.map((i) => ({ sku: i.supplierSku, quantity: i.quantity })),
    };
    const data = await call<{ orderId?: string; orderNumber?: string; orderStatus?: string }>(ctx, "/shopping/order/createOrderV3", { method: "POST", body });
    if (!data?.orderId) throw new RetryableError("CJ did not return an order id");
    return { externalRef: data.orderId, note: `CJ order ${data.orderId} created (${data.orderStatus ?? "CREATED"}). Pay it in CJ to release it; the TikTok label is uploaded after payment.` };
  },

  async getOrderStatus(ctx, externalRef) {
    const d = await call<{ orderStatus?: string; trackNumber?: string }>(ctx, `/shopping/order/getOrderDetail?orderId=${encodeURIComponent(externalRef)}`, { method: "GET" });
    const status = String(d?.orderStatus ?? "UNKNOWN");
    return { status, phase: mapStatus(status), trackingNumber: d?.trackNumber ?? null };
  },

  async transferLabel(ctx, externalRef, label) {
    const form = new FormData();
    form.set("orderId", label.orderNumber);
    form.set("cjOrderId", externalRef);
    form.set("cjShippingCompanyName", ctx.config.carrierName || label.carrier);
    form.set("trackNumber", label.trackingNumber);
    form.set("waybillFile", new Blob([new Uint8Array(label.pdf)], { type: "application/pdf" }), `${label.trackingNumber}.pdf`);
    const ok = await call<boolean>(ctx, "/shopping/order/uploadWaybillInfo", { method: "POST", form });
    if (ok === false) throw new PermanentError("CJ did not accept the label upload");
  },

  async cancelOrder(ctx, externalRef) {
    const cur = await cjConnector.getOrderStatus!(ctx, externalRef);
    const s = cur.status.toUpperCase();
    if (s === "CREATED" || s === "IN_CART") {
      await call(ctx, `/shopping/order/deleteOrder?orderId=${encodeURIComponent(externalRef)}`, { method: "DELETE" });
      return { status: "DELETED" };
    }
    if (s === "UNPAID") {
      const d = await call<{ status?: string }>(ctx, "/shopping/order/cancel", { method: "POST", body: { cjOrderId: externalRef } });
      return { status: d?.status ?? "PROCESSING" };
    }
    // Paid orders cannot be cancelled through the API (CJ docs): a human must handle it with CJ.
    throw new PermanentError(`CJ order ${externalRef} is ${s}: cancel it with CJ support (paid orders cannot be cancelled via the API)`);
  },

  verifyWebhook(ctx, rawBody, headers) {
    const openId = (ctx.state as TokenState).openId ?? ctx.config.openId;
    const sign = headers.get("sign");
    if (!openId || !sign) return false;
    const expected = createHmac("sha256", openId).update(rawBody, "utf8").digest("base64");
    const a = Buffer.from(expected);
    const b = Buffer.from(sign);
    return a.length === b.length && timingSafeEqual(a, b);
  },
};
