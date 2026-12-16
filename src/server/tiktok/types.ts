/** Subset of TikTok Shop 202309 payloads used by BidOnIce. Amounts are decimal strings. */
export type TtsRecipient = {
  name?: string;
  phone_number?: string;
  address_line1?: string;
  address_line2?: string;
  postal_code?: string;
  region_code?: string;
  full_address?: string;
  district_info?: Array<{ address_level_name?: string; address_name?: string }>;
};

export type TtsLineItem = {
  id: string;
  sku_id?: string;
  seller_sku?: string;
  product_id?: string;
  product_name: string;
  sku_name?: string;
  original_price: string;
  sale_price: string;
  seller_discount?: string;
  platform_discount?: string;
  package_id?: string;
  display_status?: string; // e.g. AWAITING_SHIPMENT, CANCELLED
  cancel_reason?: string;
};

export type TtsOrder = {
  id: string;
  status: string; // UNPAID | ON_HOLD | AWAITING_SHIPMENT | PARTIALLY_SHIPPING | AWAITING_COLLECTION | IN_TRANSIT | DELIVERED | COMPLETED | CANCELLED
  is_on_hold_order?: boolean;
  create_time: number;
  update_time: number;
  paid_time?: number;
  rts_sla_time?: number; // ship-by deadline (unix s)
  shipping_type?: "TIKTOK" | "SELLER";
  delivery_option_id?: string;
  warehouse_id?: string;
  user_id?: string;
  cancel_reason?: string;
  recipient_address?: TtsRecipient;
  payment: {
    currency: string;
    sub_total?: string;
    shipping_fee?: string;
    seller_discount?: string;
    platform_discount?: string;
    total_amount?: string;
    original_total_product_price?: string;
    tax?: string;
  };
  line_items: TtsLineItem[];
};

export type TtsProduct = {
  id: string;
  title: string;
  status?: string;
  category_id?: string;
  main_image_url?: string;
  skus: Array<{ id: string; seller_sku?: string; price?: { sale_price?: string }; sales_attributes?: Array<{ name: string; value_name: string }> }>;
};

export type TtsWarehouse = { id: string; name: string; type?: string; is_default?: boolean; effect_status?: string; city?: string; state?: string };

export type TtsShippingService = { id: string; name: string; price_cents: number; currency: string; earliest_delivery_days?: number; latest_delivery_days?: number };

export type TtsPackage = {
  id: string;
  status: string; // PROCESSING | FULFILLING | COMPLETED | CANCELLED
  order_ids: string[];
  line_item_ids: string[];
  tracking_number?: string;
  shipping_provider_name?: string;
  shipping_service_id?: string;
};

export type TtsTrackingEvent = { occurred_at: number; description: string; status?: string; location?: string };

export type TtsAfterSale = {
  id: string;
  order_id: string;
  kind: "CANCELLATION" | "RETURN";
  type: string; // CANCEL | REFUND_ONLY | RETURN_AND_REFUND | REPLACEMENT
  status: string;
  reason?: string;
  refund_amount?: string;
  return_shipping_fee?: string;
  update_time: number;
  line_item_ids?: string[];
};

export type TtsStatement = { id: string; statement_time: number; currency: string; revenue_amount: string; fee_amount: string; adjustment_amount?: string; shipping_cost_amount?: string; settlement_amount: string; payment_status?: string; payment_id?: string };

export type TtsOrderTransaction = {
  id: string;
  statement_id?: string;
  settled_time: number;
  revenue_amount: string;
  referral_fee_amount?: string;
  transaction_fee_amount?: string;
  other_fee_amount?: string;
  shipping_cost_amount?: string;
  refund_amount?: string;
  adjustment_amount?: string;
  settlement_amount: string;
};

export type ShipPackageInput = {
  orderId: string;
  tiktokPackageId?: string;
  lineItemIds: string[];
  shippingServiceId: string;
  weightGrams: number;
  dims: { lengthCm: number; widthCm: number; heightCm: number };
};

export type ShipPackageResult = { packageId: string; trackingNumber: string; shippingProvider: string; costCents: number | null };

/** Everything BidOnIce needs from TikTok. Implemented by the live HTTP client and the sandbox. */
export interface TikTokGateway {
  readonly kind: "live" | "sandbox";
  getAuthorizedShops(): Promise<Array<{ id: string; name: string; cipher: string; region: string; seller_type?: string }>>;
  getOrders(orderIds: string[]): Promise<TtsOrder[]>;
  searchOrders(p: { updateTimeGe: number; updateTimeLt: number; pageToken?: string }): Promise<{ orders: TtsOrder[]; nextPageToken?: string }>;
  searchProducts(p: { pageToken?: string }): Promise<{ products: TtsProduct[]; nextPageToken?: string }>;
  updateInventory(productId: string, skus: Array<{ skuId: string; warehouseId: string; quantity: number }>): Promise<void>;
  getWarehouses(): Promise<TtsWarehouse[]>;
  getPackageDetail(packageId: string): Promise<TtsPackage | null>;
  /** Packages TikTok says may be combined: groups of package ids. */
  searchCombinablePackages(): Promise<Array<{ packageIds: string[]; orderIds: string[] }>>;
  combinePackages(packageIds: string[]): Promise<{ packageId: string }>;
  getEligibleShippingServices(orderId: string, p: { lineItemIds: string[]; weightGrams: number; dims: { lengthCm: number; widthCm: number; heightCm: number } }): Promise<TtsShippingService[]>;
  /** Buys the TikTok Shipping label (create package with a shipping service). */
  shipPackage(input: ShipPackageInput): Promise<ShipPackageResult>;
  /** Looks up whether a label already exists for these line items (timeout recovery). */
  findPackageForLineItems(orderId: string, lineItemIds: string[]): Promise<TtsPackage | null>;
  getShippingDocument(packageId: string): Promise<{ url: string } | { data: Buffer }>;
  downloadDocument(url: string): Promise<Buffer>;
  getTracking(orderId: string): Promise<TtsTrackingEvent[]>;
  searchAfterSales(p: { updateTimeGe: number }): Promise<TtsAfterSale[]>;
  getStatements(p: { statementTimeGe: number; statementTimeLt: number }): Promise<TtsStatement[]>;
  getOrderStatementTransactions(orderId: string): Promise<TtsOrderTransaction[]>;
}
