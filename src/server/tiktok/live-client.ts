import { env } from "@/lib/env";
import { clock } from "@/lib/clock";
import { TimeoutError, RetryableError, RateLimitedError } from "@/lib/errors";
import { parseMoneyToCents } from "@/lib/money";
import { TT, TT_ERRORS, SHIPPING_DOCUMENT_TYPE, type EndpointName } from "./endpoints";
import { signRequest } from "./signing";
import { getAccessToken, refreshShopToken } from "./tokens";
import { TikTokApiError, TikTokBusinessError, TikTokPermissionError, TikTokTokenExpiredError } from "./errors";
import type { TikTokShop } from "@/generated/prisma/client";
import type { ShipPackageInput, ShipPackageResult, TikTokGateway, TtsAfterSale, TtsOrder, TtsOrderTransaction, TtsPackage, TtsProduct, TtsShippingService, TtsStatement, TtsTrackingEvent, TtsWarehouse } from "./types";

type Envelope<T> = { code: number; message: string; request_id?: string; data?: T };
type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * HTTP client for the TikTok Shop Open API. Field mappings below follow the 202309 payloads
 * and are defensive (tolerate missing fields); verify each against Partner Center.
 */
export class LiveTikTokClient implements TikTokGateway {
  readonly kind = "live" as const;
  constructor(private shop: TikTokShop, private timeoutMs = 20_000) {}

  async call<T>(name: EndpointName, opts: { pathParams?: Record<string, string>; query?: Record<string, string | number | undefined>; body?: unknown } = {}, retriedAuth = false): Promise<T> {
    const e = env();
    const def = TT[name];
    const appKey = e.TIKTOK_APP_KEY!;
    const appSecret = e.TIKTOK_APP_SECRET!;
    let path: string = def.path;
    for (const [k, v] of Object.entries(opts.pathParams ?? {})) path = path.replace(`{${k}}`, encodeURIComponent(v));
    const query: Record<string, string | number | undefined> = {
      ...opts.query,
      app_key: appKey,
      timestamp: Math.floor(clock.ms() / 1000),
      ...(def.shopScoped ? { shop_cipher: this.shop.shopCipher ?? undefined } : {}),
    };
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const sign = signRequest({ appSecret, path, query, body });
    const url = new URL(path, e.TIKTOK_API_BASE);
    for (const [k, v] of Object.entries({ ...query, sign })) if (v !== undefined) url.searchParams.set(k, String(v));
    const token = await getAccessToken(this.shop);

    let res: Response;
    try {
      res = await fetch(url, {
        method: def.method,
        headers: { "content-type": "application/json", "x-tts-access-token": token },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Network failure or timeout: the outcome is UNKNOWN for writes. Callers that buy labels
      // treat this as "needs verification", never as "failed".
      throw new TimeoutError(`TikTok ${name} request did not complete: ${err instanceof Error ? err.name : "error"}`);
    }
    if (res.status === TT_ERRORS.rateLimitedHttpStatus) {
      const ra = Number(res.headers.get("retry-after"));
      throw new RateLimitedError(`TikTok rate limited on ${name}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000);
    }
    if (res.status >= 500) throw new TikTokApiError(`TikTok ${name} HTTP ${res.status}`, null, res.status);
    const json = (await res.json().catch(() => ({ code: -1, message: "invalid JSON" }))) as Envelope<T>;
    if (json.code === 0) return json.data as T;
    if ((TT_ERRORS.expiredTokenCodes as readonly number[]).includes(json.code) || res.status === 401) {
      if (!retriedAuth) {
        await refreshShopToken(this.shop.id);
        return this.call<T>(name, opts, true);
      }
      throw new TikTokTokenExpiredError();
    }
    if ((TT_ERRORS.permissionDeniedCodes as readonly number[]).includes(json.code) || res.status === 403) {
      throw new TikTokPermissionError(`TikTok denied ${name} (code ${json.code}): ${json.message}`, json.code);
    }
    if (res.status >= 400 && res.status < 500) throw new TikTokBusinessError(`TikTok ${name} rejected (code ${json.code}): ${json.message}`, json.code);
    throw new TikTokApiError(`TikTok ${name} error ${json.code}: ${json.message}`, json.code, res.status, json.request_id);
  }

  async getAuthorizedShops() {
    const d = await this.call<Any>("getAuthorizedShops");
    return ((d?.shops ?? []) as Any[]).map((s) => ({ id: String(s.id), name: s.name, cipher: s.cipher, region: s.region, seller_type: s.seller_type }));
  }

  async getOrders(orderIds: string[]): Promise<TtsOrder[]> {
    const out: TtsOrder[] = [];
    for (let i = 0; i < orderIds.length; i += 50) {
      const d = await this.call<Any>("getOrderDetail", { query: { ids: orderIds.slice(i, i + 50).join(",") } });
      out.push(...((d?.orders ?? []) as TtsOrder[]));
    }
    return out;
  }

  async searchOrders(p: { updateTimeGe: number; updateTimeLt: number; pageToken?: string }) {
    const d = await this.call<Any>("searchOrders", {
      query: { page_size: 50, page_token: p.pageToken, sort_field: "update_time", sort_order: "ASC" },
      body: { update_time_ge: p.updateTimeGe, update_time_lt: p.updateTimeLt },
    });
    return { orders: (d?.orders ?? []) as TtsOrder[], nextPageToken: d?.next_page_token || undefined };
  }

  async searchProducts(p: { pageToken?: string }) {
    const d = await this.call<Any>("searchProducts", { query: { page_size: 50, page_token: p.pageToken }, body: {} });
    return { products: (d?.products ?? []) as TtsProduct[], nextPageToken: d?.next_page_token || undefined };
  }

  async updateInventory(productId: string, skus: Array<{ skuId: string; warehouseId: string; quantity: number }>) {
    const bySku = new Map<string, Array<{ warehouse_id: string; quantity: number }>>();
    for (const s of skus) bySku.set(s.skuId, [...(bySku.get(s.skuId) ?? []), { warehouse_id: s.warehouseId, quantity: s.quantity }]);
    await this.call("updateInventory", { pathParams: { product_id: productId }, body: { skus: [...bySku].map(([id, inventory]) => ({ id, inventory })) } });
  }

  async getWarehouses(): Promise<TtsWarehouse[]> {
    const d = await this.call<Any>("getWarehouses");
    return ((d?.warehouses ?? []) as Any[]).map((w) => ({ id: String(w.id), name: w.name, type: w.type, is_default: w.is_default, effect_status: w.effect_status, city: w.address?.city, state: w.address?.state }));
  }

  async getPackageDetail(packageId: string): Promise<TtsPackage | null> {
    const d = await this.call<Any>("getPackageDetail", { pathParams: { package_id: packageId } });
    if (!d) return null;
    return {
      id: String(d.package_id ?? packageId),
      status: d.package_status ?? "UNKNOWN",
      order_ids: ((d.orders ?? []) as Any[]).map((o) => String(o.id)),
      line_item_ids: ((d.orders ?? []) as Any[]).flatMap((o) => ((o.skus ?? o.line_items ?? []) as Any[]).flatMap((s) => s.line_item_ids ?? (s.id ? [s.id] : []))),
      tracking_number: d.tracking_number || undefined,
      shipping_provider_name: d.shipping_provider_name || undefined,
      shipping_service_id: d.shipping_service_info?.id,
    };
  }

  async searchCombinablePackages() {
    const d = await this.call<Any>("searchCombinablePackages", { query: { page_size: 50 } });
    return ((d?.combinable_packages ?? []) as Any[]).map((g) => ({ packageIds: ((g.package_ids ?? []) as unknown[]).map(String), orderIds: ((g.order_ids ?? []) as unknown[]).map(String) }));
  }

  async combinePackages(packageIds: string[]) {
    const d = await this.call<Any>("combinePackages", { body: { combinable_packages: [{ id: packageIds[0], order_ids: [], package_ids: packageIds }] } });
    return { packageId: String(d?.packages?.[0]?.id ?? packageIds[0]) };
  }

  async getEligibleShippingServices(orderId: string, p: { lineItemIds: string[]; weightGrams: number; dims: { lengthCm: number; widthCm: number; heightCm: number } }): Promise<TtsShippingService[]> {
    const d = await this.call<Any>("getEligibleShippingServices", {
      pathParams: { order_id: orderId },
      body: { order_line_item_ids: p.lineItemIds, weight: { value: String(p.weightGrams), unit: "GRAM" }, dimension: { length: String(p.dims.lengthCm), width: String(p.dims.widthCm), height: String(p.dims.heightCm), unit: "CM" } },
    });
    return ((d?.shipping_services ?? []) as Any[]).map((s) => ({ id: String(s.id), name: s.name, price_cents: parseMoneyToCents(s.price ?? "0"), currency: s.currency ?? "USD", earliest_delivery_days: s.earliest_delivery_days, latest_delivery_days: s.latest_delivery_days }));
  }

  async shipPackage(input: ShipPackageInput): Promise<ShipPackageResult> {
    const d = await this.call<Any>("createPackages", {
      body: {
        order_id: input.orderId,
        order_line_item_ids: input.lineItemIds,
        shipping_service_id: input.shippingServiceId,
        weight: { value: String(input.weightGrams), unit: "GRAM" },
        dimension: { length: String(input.dims.lengthCm), width: String(input.dims.widthCm), height: String(input.dims.heightCm), unit: "CM" },
      },
    });
    const packageId = String(d?.package_id ?? input.tiktokPackageId ?? "");
    // Tracking may be assigned asynchronously; re-read package detail to obtain it.
    const detail = packageId ? await this.getPackageDetail(packageId) : null;
    if (!detail?.tracking_number) throw new TikTokApiError("Package created but tracking number not yet available", null, null);
    return { packageId, trackingNumber: detail.tracking_number, shippingProvider: detail.shipping_provider_name ?? "TikTok Shipping", costCents: d?.shipping_service_info?.price ? parseMoneyToCents(d.shipping_service_info.price) : null };
  }

  async findPackageForLineItems(orderId: string, lineItemIds: string[]): Promise<TtsPackage | null> {
    const [order] = await this.getOrders([orderId]);
    const pkgId = order?.line_items.find((l) => lineItemIds.includes(l.id) && l.package_id)?.package_id;
    if (!pkgId) return null;
    const pkg = await this.getPackageDetail(pkgId);
    return pkg?.tracking_number ? pkg : null;
  }

  async getShippingDocument(packageId: string) {
    const d = await this.call<Any>("getShippingDocument", { pathParams: { package_id: packageId }, query: { document_type: SHIPPING_DOCUMENT_TYPE, document_size: "A6" } });
    if (!d?.doc_url) throw new TikTokApiError("Shipping document not yet available", null, null);
    return { url: String(d.doc_url) };
  }

  async downloadDocument(url: string): Promise<Buffer> {
    const u = new URL(url);
    if (u.protocol !== "https:") throw new TikTokBusinessError("Refusing non-HTTPS document URL", null);
    const res = await fetch(u, { signal: AbortSignal.timeout(this.timeoutMs) }).catch(() => {
      throw new TimeoutError("Shipping document download failed");
    });
    if (!res.ok) throw new RetryableError(`Shipping document download HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getTracking(orderId: string): Promise<TtsTrackingEvent[]> {
    const d = await this.call<Any>("getTracking", { pathParams: { order_id: orderId } });
    return ((d?.tracking ?? []) as Any[]).map((t) => ({ occurred_at: Math.floor(Number(t.update_time_millis ?? 0) / 1000) || Number(t.update_time ?? 0), description: String(t.description ?? ""), location: undefined }));
  }

  async searchAfterSales(p: { updateTimeGe: number }): Promise<TtsAfterSale[]> {
    const c = await this.call<Any>("searchCancellations", { query: { page_size: 50 }, body: { update_time_ge: p.updateTimeGe } });
    const r = await this.call<Any>("searchReturns", { query: { page_size: 50 }, body: { update_time_ge: p.updateTimeGe } });
    const cancels = ((c?.cancellations ?? []) as Any[]).map((x) => ({ id: String(x.cancel_id), order_id: String(x.order_id), kind: "CANCELLATION" as const, type: x.cancel_type ?? "CANCEL", status: x.cancel_status, reason: x.cancel_reason, refund_amount: x.refund_amount?.refund_total, update_time: Number(x.update_time), line_item_ids: ((x.cancel_line_items ?? []) as Any[]).map((l) => String(l.order_line_item_id)) }));
    const returns = ((r?.return_orders ?? []) as Any[]).map((x) => ({ id: String(x.return_id), order_id: String(x.order_id), kind: "RETURN" as const, type: x.return_type ?? "RETURN_AND_REFUND", status: x.return_status, reason: x.return_reason, refund_amount: x.refund_amount?.refund_total, return_shipping_fee: x.shipping_fee_amount, update_time: Number(x.update_time), line_item_ids: ((x.return_line_items ?? []) as Any[]).map((l) => String(l.order_line_item_id)) }));
    return [...cancels, ...returns];
  }

  async getStatements(p: { statementTimeGe: number; statementTimeLt: number }): Promise<TtsStatement[]> {
    const d = await this.call<Any>("getStatements", { query: { statement_time_ge: p.statementTimeGe, statement_time_lt: p.statementTimeLt, page_size: 50, sort_field: "statement_time" } });
    return ((d?.statements ?? []) as Any[]).map((s) => ({ id: String(s.id), statement_time: Number(s.statement_time), currency: s.currency, revenue_amount: s.revenue_amount, fee_amount: s.fee_amount, adjustment_amount: s.adjustment_amount, shipping_cost_amount: s.shipping_cost_amount, settlement_amount: s.settlement_amount, payment_status: s.payment_status, payment_id: s.payment_id }));
  }

  async getOrderStatementTransactions(orderId: string): Promise<TtsOrderTransaction[]> {
    const d = await this.call<Any>("getOrderStatementTransactions", { pathParams: { order_id: orderId } });
    return ((d?.statement_transactions ?? []) as Any[]).map((t) => ({
      id: String(t.id),
      statement_id: t.statement_id,
      settled_time: Number(t.settled_time ?? clock.ms() / 1000),
      revenue_amount: t.revenue_amount ?? "0",
      referral_fee_amount: t.fee_tax_breakdown?.fee?.referral_fee_amount ?? t.referral_fee_amount,
      transaction_fee_amount: t.fee_tax_breakdown?.fee?.transaction_fee_amount ?? t.transaction_fee_amount,
      other_fee_amount: t.other_fee_amount,
      shipping_cost_amount: t.shipping_cost_amount,
      refund_amount: t.refund_amount,
      adjustment_amount: t.adjustment_amount,
      settlement_amount: t.settlement_amount ?? "0",
    }));
  }
}
