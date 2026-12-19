import { prisma, Prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { RateLimitedError, RetryableError, TimeoutError } from "@/lib/errors";
import { applyBps, parseMoneyToCents } from "@/lib/money";
import { TikTokBusinessError } from "./errors";
import type { ShipPackageInput, ShipPackageResult, TikTokGateway, TtsAfterSale, TtsOrder, TtsOrderTransaction, TtsPackage, TtsProduct, TtsShippingService, TtsStatement, TtsTrackingEvent, TtsWarehouse } from "./types";

/**
 * SANDBOX TikTok gateway. Never contacts TikTok. Used for DEMO mode, automated tests and the
 * LIVE simulation. Everything it produces is marked simulated: tracking numbers start with
 * "SIM-" and labels are watermarked "SIMULATED — NOT A VALID SHIPPING LABEL".
 */

type SandboxPackage = TtsPackage & {
  shopId: string;
  labelPurchased: boolean;
  labelCostCents: number;
  tracking: TtsTrackingEvent[];
};

type FaultConfig = {
  outageUntilMs: number; // all calls fail with 503 until this (virtual) time
  rateLimitRate: number;
  labelTimeoutRate: number;
  /** When a label call times out, did TikTok actually buy it? (the dangerous case) */
  ghostSuccessOnTimeout: boolean;
  /** Optional probability override for ghostSuccessOnTimeout (0..1). */
  ghostSuccessProbability: number | null;
  labelFailureRate: number;
  rng: () => number;
};

export const sandboxControl: FaultConfig & { labelPurchases: number; calls: Record<string, number> } = {
  outageUntilMs: 0,
  rateLimitRate: 0,
  labelTimeoutRate: 0,
  ghostSuccessOnTimeout: true,
  ghostSuccessProbability: null,
  labelFailureRate: 0,
  rng: Math.random,
  labelPurchases: 0,
  calls: {},
};

export function resetSandboxControl() {
  Object.assign(sandboxControl, { outageUntilMs: 0, rateLimitRate: 0, labelTimeoutRate: 0, ghostSuccessOnTimeout: true, ghostSuccessProbability: null, labelFailureRate: 0, rng: Math.random, labelPurchases: 0, calls: {} });
}

async function getRec<T>(kind: string, key: string): Promise<T | null> {
  const r = await prisma.sandboxRecord.findUnique({ where: { kind_key: { kind, key } } });
  return (r?.data as T) ?? null;
}
async function putRec(kind: string, key: string, data: unknown) {
  await prisma.sandboxRecord.upsert({
    where: { kind_key: { kind, key } },
    create: { kind, key, data: data as Prisma.InputJsonValue },
    update: { data: data as Prisma.InputJsonValue },
  });
}
async function listRec<T>(kind: string): Promise<T[]> {
  const rows = await prisma.sandboxRecord.findMany({ where: { kind } });
  return rows.map((r) => r.data as T);
}

const nowS = () => Math.floor(clock.ms() / 1000);

class SandboxGateway implements TikTokGateway {
  readonly kind = "sandbox" as const;
  constructor(private shopId: string) {}

  private async gate(op: string, opts: { rateLimitable?: boolean } = {}) {
    sandboxControl.calls[op] = (sandboxControl.calls[op] ?? 0) + 1;
    if (clock.ms() < sandboxControl.outageUntilMs) throw new RetryableError(`SANDBOX: TikTok unavailable (503) during ${op}`);
    if (opts.rateLimitable !== false && sandboxControl.rateLimitRate > 0 && sandboxControl.rng() < sandboxControl.rateLimitRate) {
      throw new RateLimitedError(`SANDBOX: rate limited on ${op}`, 30_000);
    }
  }

  async getAuthorizedShops() {
    await this.gate("getAuthorizedShops");
    return [{ id: this.shopId, name: "Sandbox Shop", cipher: `SANDBOX_${this.shopId}`, region: "US", seller_type: "LOCAL" }];
  }

  async getOrders(orderIds: string[]) {
    await this.gate("getOrders");
    const out: TtsOrder[] = [];
    for (const id of orderIds) {
      const o = await getRec<TtsOrder>("order", id);
      if (o) out.push(o);
    }
    return out;
  }

  async searchOrders(p: { updateTimeGe: number; updateTimeLt: number }) {
    await this.gate("searchOrders");
    const all = await listRec<TtsOrder & { _shop: string }>("order");
    return { orders: all.filter((o) => o._shop === this.shopId && o.update_time >= p.updateTimeGe && o.update_time < p.updateTimeLt) };
  }

  async searchProducts() {
    await this.gate("searchProducts");
    return { products: await listRec<TtsProduct>(`product:${this.shopId}`) };
  }

  async updateInventory(productId: string, skus: Array<{ skuId: string; warehouseId: string; quantity: number }>) {
    await this.gate("updateInventory");
    await putRec("inventory", `${this.shopId}:${productId}`, { skus, at: nowS() });
  }

  async getWarehouses(): Promise<TtsWarehouse[]> {
    await this.gate("getWarehouses");
    return (await listRec<TtsWarehouse>(`warehouse:${this.shopId}`)) ?? [];
  }

  async getPackageDetail(packageId: string) {
    await this.gate("getPackageDetail", { rateLimitable: false });
    const p = await getRec<SandboxPackage>("package", packageId);
    return p ? stripPkg(p) : null;
  }

  async searchCombinablePackages() {
    await this.gate("searchCombinablePackages");
    const pkgs = (await listRec<SandboxPackage>("package")).filter((p) => p.shopId === this.shopId && !p.labelPurchased && p.status === "PROCESSING");
    const orders = new Map<string, TtsOrder & { _buyer: string }>();
    for (const p of pkgs) for (const oid of p.order_ids) {
      const o = await getRec<TtsOrder & { _buyer: string }>("order", oid);
      if (o) orders.set(oid, o);
    }
    const groups = new Map<string, SandboxPackage[]>();
    for (const p of pkgs) {
      const o = orders.get(p.order_ids[0]);
      if (!o || o.status !== "AWAITING_SHIPMENT" || o.is_on_hold_order) continue;
      const k = `${o._buyer}|${o.warehouse_id}|${o.shipping_type}`;
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    return [...groups.values()].filter((g) => g.length > 1).map((g) => ({ packageIds: g.map((p) => p.id), orderIds: g.flatMap((p) => p.order_ids) }));
  }

  async combinePackages(packageIds: string[]) {
    await this.gate("combinePackages");
    const pkgs = (await Promise.all(packageIds.map((id) => getRec<SandboxPackage>("package", id)))).filter(Boolean) as SandboxPackage[];
    if (pkgs.length !== packageIds.length || pkgs.some((p) => p.labelPurchased)) throw new TikTokBusinessError("SANDBOX: packages not combinable", 21011001);
    const [keep, ...rest] = pkgs;
    keep.order_ids = [...new Set(pkgs.flatMap((p) => p.order_ids))];
    keep.line_item_ids = pkgs.flatMap((p) => p.line_item_ids);
    await putRec("package", keep.id, keep);
    for (const r of rest) {
      await putRec("package", r.id, { ...r, status: "CANCELLED", order_ids: [], line_item_ids: [] });
    }
    for (const oid of keep.order_ids) {
      const o = await getRec<TtsOrder>("order", oid);
      if (!o) continue;
      o.line_items = o.line_items.map((l) => (keep.line_item_ids.includes(l.id) ? { ...l, package_id: keep.id } : l));
      await putRec("order", oid, o);
    }
    return { packageId: keep.id };
  }

  async getEligibleShippingServices(_orderId: string, p: { weightGrams: number }): Promise<TtsShippingService[]> {
    await this.gate("getEligibleShippingServices");
    const base = 450 + Math.ceil(p.weightGrams / 100) * 35; // deterministic sandbox rate
    return [
      { id: "SANDBOX_GROUND", name: "SIMULATED Ground Advantage", price_cents: base, currency: "USD", earliest_delivery_days: 2, latest_delivery_days: 5 },
      { id: "SANDBOX_PRIORITY", name: "SIMULATED Priority", price_cents: base + 600, currency: "USD", earliest_delivery_days: 1, latest_delivery_days: 3 },
    ];
  }

  async shipPackage(input: ShipPackageInput): Promise<ShipPackageResult> {
    await this.gate("shipPackage", { rateLimitable: false });
    let existing = input.tiktokPackageId ? await getRec<SandboxPackage>("package", input.tiktokPackageId) : await this.findPkgByLines(input.lineItemIds);
    // Like TikTok's per-line-item package creation: labelling only some items of an unlabelled
    // package (e.g. items shipping from different suppliers' warehouses) splits them into their own package.
    // The split is only applied once a label is actually bought (a failed request changes nothing).
    let splitParent: SandboxPackage | null = null;
    if (existing && !existing.labelPurchased) {
      const isStrictSubset = input.lineItemIds.length < existing.line_item_ids.length && input.lineItemIds.every((id) => existing!.line_item_ids.includes(id));
      if (isStrictSubset) {
        splitParent = existing;
        existing = null;
      }
    }
    if (existing?.labelPurchased) throw new TikTokBusinessError("SANDBOX: package already has a shipping label", 21001002);
    // Like TikTok: a label can only be created for items that are actually in the package.
    if (existing && !input.lineItemIds.every((id) => existing!.line_item_ids.includes(id))) throw new TikTokBusinessError("SANDBOX: line items are not in this package", 21001003);
    if (sandboxControl.labelFailureRate > 0 && sandboxControl.rng() < sandboxControl.labelFailureRate) {
      throw new TikTokBusinessError("SANDBOX: shipping service temporarily unavailable for this package", 21002003);
    }
    const timedOut = sandboxControl.labelTimeoutRate > 0 && sandboxControl.rng() < sandboxControl.labelTimeoutRate;
    const ghost = sandboxControl.ghostSuccessProbability !== null ? sandboxControl.rng() < sandboxControl.ghostSuccessProbability : sandboxControl.ghostSuccessOnTimeout;
    if (timedOut && !ghost) throw new TimeoutError("SANDBOX: label request timed out (not purchased)");
    const services = await this.getEligibleShippingServices(input.orderId, { weightGrams: input.weightGrams });
    const svc = services.find((s) => s.id === input.shippingServiceId) ?? services[0];
    const pkgId = existing?.id ?? `SIMPKG${Math.floor(sandboxControl.rng() * 1e12)}`;
    if (splitParent) {
      const wanted = new Set(input.lineItemIds);
      await putRec("package", splitParent.id, { ...splitParent, line_item_ids: splitParent.line_item_ids.filter((id) => !wanted.has(id)) });
    }
    const pkg: SandboxPackage = {
      ...(existing ?? { id: pkgId, order_ids: splitParent?.order_ids ?? [input.orderId], line_item_ids: input.lineItemIds, shopId: this.shopId, tracking: [] }),
      id: pkgId,
      status: "FULFILLING",
      labelPurchased: true,
      labelCostCents: svc.price_cents,
      tracking_number: `SIM-${pkgId.slice(-8)}-${Math.floor(sandboxControl.rng() * 1e6).toString().padStart(6, "0")}`,
      shipping_provider_name: "SIMULATED CARRIER",
      shipping_service_id: svc.id,
      tracking: [{ occurred_at: nowS(), description: "Shipping label created (simulated)", status: "LABEL_CREATED" }],
    } as SandboxPackage;
    await putRec("package", pkgId, pkg);
    sandboxControl.labelPurchases++;
    if (timedOut) throw new TimeoutError("SANDBOX: label request timed out (purchase actually succeeded)");
    return { packageId: pkgId, trackingNumber: pkg.tracking_number!, shippingProvider: pkg.shipping_provider_name!, costCents: svc.price_cents };
  }

  private async findPkgByLines(lineItemIds: string[]) {
    const all = await listRec<SandboxPackage>("package");
    return all.find((p) => p.line_item_ids.some((l) => lineItemIds.includes(l)) && p.status !== "CANCELLED") ?? null;
  }

  async findPackageForLineItems(_orderId: string, lineItemIds: string[]) {
    await this.gate("findPackageForLineItems", { rateLimitable: false });
    const p = await this.findPkgByLines(lineItemIds);
    return p?.labelPurchased ? stripPkg(p) : null;
  }

  async getShippingDocument(packageId: string) {
    await this.gate("getShippingDocument");
    const p = await getRec<SandboxPackage>("package", packageId);
    if (!p?.labelPurchased) throw new TikTokBusinessError("SANDBOX: no label for package", 21003001);
    return { data: simulatedLabelPdf(p.id, p.tracking_number ?? "") };
  }

  async downloadDocument(): Promise<Buffer> {
    throw new Error("Sandbox returns document data inline");
  }

  async getTracking(orderId: string) {
    await this.gate("getTracking");
    const all = await listRec<SandboxPackage>("package");
    return all.filter((p) => p.order_ids.includes(orderId) && p.labelPurchased).flatMap((p) => p.tracking);
  }

  async searchAfterSales(p: { updateTimeGe: number }) {
    await this.gate("searchAfterSales");
    return (await listRec<TtsAfterSale & { _shop: string }>("aftersale")).filter((a) => a._shop === this.shopId && a.update_time >= p.updateTimeGe);
  }

  async getStatements(p: { statementTimeGe: number; statementTimeLt: number }) {
    await this.gate("getStatements");
    return (await listRec<TtsStatement & { _shop: string }>("statement")).filter((s) => s._shop === this.shopId && s.statement_time >= p.statementTimeGe && s.statement_time < p.statementTimeLt);
  }

  async getOrderStatementTransactions(orderId: string) {
    await this.gate("getOrderStatementTransactions");
    return (await getRec<TtsOrderTransaction[]>("order_txn", orderId)) ?? [];
  }
}

function stripPkg(p: SandboxPackage): TtsPackage {
  return { id: p.id, status: p.status, order_ids: p.order_ids, line_item_ids: p.line_item_ids, tracking_number: p.tracking_number, shipping_provider_name: p.shipping_provider_name, shipping_service_id: p.shipping_service_id };
}

export function sandboxGateway(shopId: string): TikTokGateway {
  return new SandboxGateway(shopId);
}

/** Minimal valid PDF, clearly watermarked as simulated. */
export function simulatedLabelPdf(packageId: string, tracking: string): Buffer {
  const text = `SIMULATED - NOT A VALID SHIPPING LABEL / Package ${packageId} / ${tracking}`.replace(/[()\\]/g, "");
  const stream = `BT /F1 12 Tf 20 200 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

// ─────────── Sandbox world controls (used by DEMO data generator, tests and simulation) ───────────

export type SandboxOrderInput = {
  shopId: string;
  orderId: string;
  buyerId: string;
  address?: { name: string; line1: string; city: string; state: string; zip: string };
  items: Array<{ lineItemId: string; skuId: string; sellerSku: string; productId?: string; productName: string; priceCents: number; sellerDiscountCents?: number; platformDiscountCents?: number }>;
  status?: string;
  onHold?: boolean;
  paid?: boolean;
  shippingFeeCents?: number;
  taxCents?: number;
  warehouseId?: string;
  shipBySeconds?: number;
};

const c2s = (c: number) => (c / 100).toFixed(2);

export async function sandboxCreateOrder(i: SandboxOrderInput): Promise<TtsOrder> {
  const now = nowS();
  const original = i.items.reduce((a, b) => a + b.priceCents, 0);
  const sellerDisc = i.items.reduce((a, b) => a + (b.sellerDiscountCents ?? 0), 0);
  const platDisc = i.items.reduce((a, b) => a + (b.platformDiscountCents ?? 0), 0);
  const ship = i.shippingFeeCents ?? 0;
  const tax = i.taxCents ?? 0;
  const pkgId = `TTPKG${i.orderId}`;
  const status = i.status ?? (i.paid === false ? "UNPAID" : "AWAITING_SHIPMENT");
  const order: TtsOrder & { _shop: string; _buyer: string } = {
    _shop: i.shopId,
    _buyer: `${i.buyerId}|${i.address?.zip ?? ""}`,
    id: i.orderId,
    status,
    is_on_hold_order: i.onHold ?? false,
    create_time: now,
    update_time: now,
    paid_time: status === "UNPAID" ? undefined : now,
    rts_sla_time: now + (i.shipBySeconds ?? 3 * 86400),
    shipping_type: "TIKTOK",
    warehouse_id: i.warehouseId,
    user_id: i.buyerId,
    recipient_address: i.address ? { name: i.address.name, address_line1: i.address.line1, postal_code: i.address.zip, region_code: "US", district_info: [{ address_level_name: "State", address_name: i.address.state }, { address_level_name: "City", address_name: i.address.city }] } : undefined,
    payment: {
      currency: "USD",
      original_total_product_price: c2s(original),
      seller_discount: c2s(sellerDisc),
      platform_discount: c2s(platDisc),
      sub_total: c2s(original - sellerDisc - platDisc),
      shipping_fee: c2s(ship),
      tax: c2s(tax),
      total_amount: c2s(original - sellerDisc - platDisc + ship + tax),
    },
    line_items: i.items.map((it) => ({
      id: it.lineItemId,
      sku_id: it.skuId,
      seller_sku: it.sellerSku,
      product_id: it.productId,
      product_name: it.productName,
      original_price: c2s(it.priceCents),
      sale_price: c2s(it.priceCents - (it.sellerDiscountCents ?? 0) - (it.platformDiscountCents ?? 0)),
      seller_discount: c2s(it.sellerDiscountCents ?? 0),
      platform_discount: c2s(it.platformDiscountCents ?? 0),
      package_id: pkgId,
      display_status: status,
    })),
  };
  await putRec("order", i.orderId, order);
  await putRec("package", pkgId, { id: pkgId, status: "PROCESSING", order_ids: [i.orderId], line_item_ids: i.items.map((x) => x.lineItemId), shopId: i.shopId, labelPurchased: false, labelCostCents: 0, tracking: [] } satisfies SandboxPackage);
  return order;
}

export async function sandboxUpdateOrder(orderId: string, patch: Partial<TtsOrder>): Promise<TtsOrder> {
  const o = await getRec<TtsOrder>("order", orderId);
  if (!o) throw new Error(`sandbox order ${orderId} not found`);
  const updated = { ...o, ...patch, update_time: Math.max(o.update_time + 1, nowS()) };
  if (patch.status) updated.line_items = updated.line_items.map((l) => ({ ...l, display_status: patch.status }));
  if (patch.status && patch.status !== "UNPAID" && !updated.paid_time && patch.status !== "CANCELLED") updated.paid_time = nowS();
  await putRec("order", orderId, updated);
  return updated;
}

export async function sandboxCancelOrder(shopId: string, orderId: string, reason = "Buyer cancelled"): Promise<TtsOrder> {
  const o = await sandboxUpdateOrder(orderId, { status: "CANCELLED", cancel_reason: reason });
  const pkgId = o.line_items[0]?.package_id;
  if (pkgId) {
    const p = await getRec<SandboxPackage>("package", pkgId);
    if (p && !p.labelPurchased) await putRec("package", pkgId, { ...p, status: "CANCELLED" });
  }
  await putRec("aftersale", `C-${orderId}`, { _shop: shopId, id: `C-${orderId}`, order_id: orderId, kind: "CANCELLATION", type: "CANCEL", status: "COMPLETED", reason, refund_amount: o.payment.total_amount, update_time: nowS(), line_item_ids: o.line_items.map((l) => l.id) });
  return o;
}

export async function sandboxRequestReturn(shopId: string, orderId: string, lineItemIds: string[], refundCents: number, reason: string) {
  await putRec("aftersale", `R-${orderId}`, { _shop: shopId, id: `R-${orderId}`, order_id: orderId, kind: "RETURN", type: "RETURN_AND_REFUND", status: "RETURN_OR_REFUND_REQUEST_PENDING", reason, refund_amount: c2s(refundCents), return_shipping_fee: "6.50", update_time: nowS(), line_item_ids: lineItemIds });
}

/** Simulates a carrier scan for a package that has a sandbox label. */
export async function sandboxCarrierScan(packageId: string, status: "PICKED_UP" | "IN_TRANSIT" | "OUT_FOR_DELIVERY" | "DELIVERED" | "EXCEPTION" | "RETURNED", description?: string) {
  const p = await getRec<SandboxPackage>("package", packageId);
  if (!p?.labelPurchased) throw new Error(`sandbox package ${packageId} has no label`);
  p.tracking.push({ occurred_at: nowS(), status, description: description ?? `${status.replace(/_/g, " ").toLowerCase()} (simulated)`, location: "Simulated, US" });
  if (status === "DELIVERED") p.status = "COMPLETED";
  await putRec("package", packageId, p);
  for (const oid of p.order_ids) {
    const map: Record<string, string> = { PICKED_UP: "IN_TRANSIT", IN_TRANSIT: "IN_TRANSIT", DELIVERED: "DELIVERED" };
    if (map[status]) await sandboxUpdateOrder(oid, { status: map[status] });
  }
}

/** Creates realistic settlement transactions for an order (referral fee + label cost deducted). */
export async function sandboxSettleOrder(shopId: string, orderId: string, referralBps = 600) {
  const o = await getRec<TtsOrder>("order", orderId);
  if (!o) throw new Error("order not found");
  const pkgs = (await listRec<SandboxPackage>("package")).filter((p) => p.order_ids.includes(orderId) && p.labelPurchased);
  // A combined package's label cost is split evenly across its orders.
  const shippingCost = pkgs.reduce((a, p) => a + Math.round(p.labelCostCents / Math.max(1, p.order_ids.length)), 0);
  const productRevenue = parseMoneyToCents(o.payment.original_total_product_price) - parseMoneyToCents(o.payment.seller_discount);
  const customerShipping = parseMoneyToCents(o.payment.shipping_fee);
  const referral = applyBps(productRevenue, referralBps);
  const net = productRevenue + customerShipping - referral - shippingCost;
  const txn: TtsOrderTransaction = {
    id: `TXN-${orderId}`,
    statement_id: `STMT-${new Date(clock.ms()).toISOString().slice(0, 10)}`,
    settled_time: nowS(),
    revenue_amount: c2s(productRevenue + customerShipping),
    referral_fee_amount: c2s(-referral),
    transaction_fee_amount: "0.00",
    shipping_cost_amount: c2s(-shippingCost),
    settlement_amount: c2s(net),
  };
  await putRec("order_txn", orderId, [txn]);
  return txn;
}

export async function sandboxSetCatalog(shopId: string, products: TtsProduct[], warehouses: TtsWarehouse[]) {
  for (const p of products) await putRec(`product:${shopId}`, p.id, p);
  for (const w of warehouses) await putRec(`warehouse:${shopId}`, w.id, w);
}
