import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { encryptJson } from "@/lib/crypto";
import { PermanentError, RateLimitedError } from "@/lib/errors";
import { enqueue } from "@/server/jobs/queue";
import { cjConnector, usStockFrom } from "@/server/suppliers/connectors/cjdropshipping";
import { connectorContext, connectorReadiness } from "@/server/suppliers/connectors";
import { pollConnectorOrders } from "@/server/suppliers/connector-sync";
import { drain, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

let f: Fixture;
type Call = { method: string; path: string; body?: unknown; form?: FormData; token?: string | null };
let calls: Call[] = [];

function mockCJ(handler: (c: Call) => { code?: number; result?: boolean; message?: string; data?: unknown; status?: number }) {
  calls = [];
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const c: Call = { method: init?.method ?? "GET", path: url.pathname.replace("/api2.0/v1", "") + url.search, token: headers["CJ-Access-Token"] ?? null };
    if (init?.body instanceof FormData) c.form = init.body; else if (typeof init?.body === "string") c.body = JSON.parse(init.body);
    calls.push(c);
    if (c.path === "/authentication/getAccessToken") return Response.json({ code: 200, result: true, data: { accessToken: "tok-1", accessTokenExpiryDate: "2027-06-01T00:00:00Z", refreshToken: "ref-1", refreshTokenExpiryDate: "2027-06-01T00:00:00Z", openId: 4242 } });
    const r = handler(c);
    return Response.json({ code: r.code ?? 200, result: r.result ?? true, message: r.message ?? "ok", data: r.data }, { status: r.status ?? 200 });
  });
}

async function cjSupplier() {
  return prisma.supplier.update({
    where: { id: f.supA.id },
    data: { connectorKey: "cjdropshipping", connectorConfigEnc: encryptJson({ apiKey: "CJ-KEY", storageId: "US-STORE-1", logisticName: "TikTok Shipping", platform: "tiktok_us", carrierName: "USPS" }) },
  });
}

beforeEach(async () => {
  await resetDb();
  f = await seedFixture({ onboarded: true });
});
afterEach(() => vi.restoreAllMocks());

describe("CJdropshipping connector (official API 2.0, mocked HTTP)", () => {
  it("is never reported as verified/connected: its capabilities are documented but untested", async () => {
    const s = await cjSupplier();
    const r = connectorReadiness(s);
    expect(r.verified).toBe(false);
    expect(r.untested).toContain("orderSubmit");
    expect(r.caps.tracking).toBe("supported");
  });

  it("authenticates with the API key, stores the token encrypted, and reuses it", async () => {
    const s = await cjSupplier();
    mockCJ(() => ({ data: [{ countryCode: "US", totalInventoryNum: 3 }] }));
    const ctx = connectorContext(s);
    await cjConnector.fetchInventory!(ctx, ["CJ-A"]);
    await cjConnector.fetchInventory!(connectorContext(await prisma.supplier.findUniqueOrThrow({ where: { id: s.id } })), ["CJ-A"]);
    expect(calls.filter((c) => c.path === "/authentication/getAccessToken")).toHaveLength(1);
    expect(calls.find((c) => c.path === "/authentication/getAccessToken")!.body).toEqual({ apiKey: "CJ-KEY" });
    expect(calls.filter((c) => c.path.startsWith("/product/stock/queryBySku")).every((c) => c.token === "tok-1")).toBe(true);
    const stored = await prisma.supplier.findUniqueOrThrow({ where: { id: s.id } });
    expect(stored.connectorStateEnc).not.toContain("tok-1");
    expect(stored.connectorConfigEnc).not.toContain("CJ-KEY");
  });

  it("re-authenticates once on an expired/invalid token, and explains a wrong API key", async () => {
    const s = await cjSupplier();
    let first = true;
    mockCJ((c) => {
      if (c.path.startsWith("/product/stock") && first) { first = false; return { code: 1600001, result: false, message: "Invalid API key or access token" }; }
      return { data: [{ countryCode: "US", totalInventoryNum: 2 }] };
    });
    const counts = await cjConnector.fetchInventory!(connectorContext(s), ["CJ-A"]);
    expect(counts.get("CJ-A")).toBe(2);
    expect(calls.filter((c) => c.path === "/authentication/getAccessToken")).toHaveLength(2);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ code: 1600005, result: false, message: "APIkey is wrong" }));
    const fresh = await prisma.supplier.update({ where: { id: s.id }, data: { connectorStateEnc: null } });
    await expect(cjConnector.verifyConnection!(connectorContext(fresh))).rejects.toThrow(/rejected the API key/);
  });

  it("treats CJ rate and daily-points limits as retryable rate limiting", async () => {
    const s = await cjSupplier();
    mockCJ(() => ({ code: 1600200, result: false, message: "Too much request", status: 200 }));
    await expect(cjConnector.fetchInventory!(connectorContext(s), ["CJ-A"])).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("counts only US-warehouse stock (China stock cannot serve TikTok US orders)", () => {
    expect(usStockFrom([{ countryCode: "CN", totalInventoryNum: 900 }, { countryCode: "US", totalInventoryNum: 7 }, { countryCode: "us", totalInventory: 3 }])).toBe(10);
    expect(usStockFrom({ inventories: [{ countryCode: "CN", totalInventoryNum: 50 }] })).toBe(0);
    expect(usStockFrom({ variantInventories: [{ inventory: [{ countryCode: "US", totalInventory: 4 }] }] })).toBe(4);
    expect(usStockFrom({})).toBeNull();
  });

  it("creates the CJ order with platform logistics and an idempotent order number, and never pays", async () => {
    const s = await cjSupplier();
    mockCJ((c) => (c.path === "/shopping/order/createOrderV3" ? { data: { orderId: "CJ-ORDER-9", orderStatus: "CREATED" } } : { data: null }));
    const payload = { assignmentId: "asg1", packageRef: "pkg1", shipBy: null, simulated: false, warehouse: { id: "w", name: "LA" }, items: [{ sku: "OUR-1", supplierSku: "CJ-VAR-1", title: "Chain", quantity: 2, imageUrl: null, specs: "" }], label: { trackingNumber: null, carrier: null, downloadUrl: null, expiresAt: null }, packing: { weightGrams: 50, dimensionsCm: null, instructions: "" } };
    const recipient = { name: "Jane Buyer", address_line1: "1 Main St", postal_code: "73301", district_info: [{ address_level_name: "State", address_name: "TX" }, { address_level_name: "City", address_name: "Austin" }] };
    const r = await cjConnector.submitOrder!(connectorContext(s), { payload, recipient });
    expect(r.externalRef).toBe("CJ-ORDER-9");
    const body = calls.find((c) => c.path === "/shopping/order/createOrderV3")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ orderNumber: "BOI-asg1", platform: "tiktok_us", shopLogisticsType: 1, storageId: "US-STORE-1", fromCountryCode: "US", shippingCountryCode: "US", shippingProvince: "TX", shippingCity: "Austin", products: [{ sku: "CJ-VAR-1", quantity: 2 }] });
    expect(calls.some((c) => /pay|confirm|createOrderV2/i.test(c.path))).toBe(false);
  });

  it("refuses to submit without a supplier SKU or required settings", async () => {
    const s = await cjSupplier();
    mockCJ(() => ({}));
    const payload = { assignmentId: "a", packageRef: "p", shipBy: null, simulated: false, warehouse: { id: "w", name: "LA" }, items: [{ sku: "OUR-1", supplierSku: null, title: "x", quantity: 1, imageUrl: null, specs: "" }], label: { trackingNumber: null, carrier: null, downloadUrl: null, expiresAt: null }, packing: { weightGrams: 1, dimensionsCm: null, instructions: "" } };
    await expect(cjConnector.submitOrder!(connectorContext(s), { payload, recipient: { name: "x", address_line1: "y" } })).rejects.toThrow(/no CJ variant SKU/);
  });

  it("cancels only unpaid orders through the API", async () => {
    const s = await cjSupplier();
    let status = "CREATED";
    mockCJ((c) => (c.path.startsWith("/shopping/order/getOrderDetail") ? { data: { orderStatus: status } } : { data: { status: "SUCCESS" } }));
    expect((await cjConnector.cancelOrder!(connectorContext(s), "CJ1")).status).toBe("DELETED");
    expect(calls.some((c) => c.method === "DELETE" && c.path.startsWith("/shopping/order/deleteOrder"))).toBe(true);
    status = "UNSHIPPED";
    await expect(cjConnector.cancelOrder!(connectorContext(s), "CJ1")).rejects.toBeInstanceOf(PermanentError);
  });

  it("verifies CJ webhook signatures: Base64(HMAC-SHA256(openId, raw body))", async () => {
    const s = await prisma.supplier.update({ where: { id: (await cjSupplier()).id }, data: { connectorStateEnc: encryptJson({ openId: "4242" }) } });
    const body = '{"messageId":"m1","type":"ORDER"}';
    const sign = createHmac("sha256", "4242").update(body).digest("base64");
    expect(cjConnector.verifyWebhook!(connectorContext(s), body, new Headers({ sign }))).toBe(true);
    expect(cjConnector.verifyWebhook!(connectorContext(s), body + " ", new Headers({ sign }))).toBe(false);
    expect(cjConnector.verifyWebhook!(connectorContext(s), body, new Headers({}))).toBe(false);
  });
});

describe("end to end through a supplier connector (APPROVAL mode, mocked CJ)", () => {
  it("submits the order to CJ, waits for payment, uploads the TikTok label after payment, then hands off", async () => {
    await cjSupplier();
    // The product's CJ variant SKU (owned stock held in CJ's US warehouse).
    const item = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: "CJ-VAR-TB", name: "bracelet", wholesaleCostCents: 100 } });
    await prisma.productVariant.update({ where: { id: f.variants[0].id }, data: { supplierCatalogItemId: item.id } });
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { mode: "APPROVAL" } });
    let cjStatus = "UNPAID";
    mockCJ((c) => {
      if (c.path === "/shopping/order/createOrderV3") return { data: { orderId: "CJ-77", orderStatus: "CREATED" } };
      if (c.path.startsWith("/shopping/order/getOrderDetail")) return { data: { orderStatus: cjStatus } };
      if (c.path === "/shopping/order/uploadWaybillInfo") return { data: true };
      return { data: null };
    });
    await placeOrder(f);
    await drain();
    clock.advance(31 * MINUTE);
    await enqueue("fulfillment.evaluate", {});
    await drain({ maxAdvanceMs: 10 * MINUTE });
    const approval = await prisma.approval.findFirstOrThrow();
    await prisma.approval.update({ where: { id: approval.id }, data: { status: "APPROVED", pendingKey: null } });
    await prisma.job.updateMany({ where: { status: "PENDING" }, data: { runAt: clock.now() } });
    await drain({ maxAdvanceMs: 10 * MINUTE });
    let a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    expect(a.status).toBe("SENT");
    expect(a.externalRef).toBe("CJ-77");
    const created = calls.find((c) => c.path === "/shopping/order/createOrderV3")!.body as Record<string, unknown>;
    expect(created.shippingCustomerName).toBe("Test Buyer"); // supplier is approved for customer data
    expect(created.products).toEqual([{ sku: "CJ-VAR-TB", quantity: 1 }]);
    // Unpaid: the owner is asked to pay in CJ; nothing is paid automatically.
    await pollConnectorOrders();
    expect(await prisma.notification.count({ where: { type: "supplier.payment_needed" } })).toBe(1);
    expect(calls.some((c) => c.path === "/shopping/order/uploadWaybillInfo")).toBe(false);
    // Paid → the TikTok label is uploaded once, and the order counts as acknowledged.
    cjStatus = "UNSHIPPED";
    await pollConnectorOrders();
    await pollConnectorOrders();
    const uploads = calls.filter((c) => c.path === "/shopping/order/uploadWaybillInfo");
    expect(uploads).toHaveLength(1);
    expect(uploads[0].form!.get("cjOrderId")).toBe("CJ-77");
    expect((uploads[0].form!.get("waybillFile") as Blob).type).toBe("application/pdf");
    a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    expect(a.status).toBe("ACKNOWLEDGED");
    // Shipped at CJ → handed off; still not "in transit" until TikTok's carrier scan.
    cjStatus = "SHIPPED";
    await pollConnectorOrders();
    a = await prisma.fulfillmentAssignment.findFirstOrThrow();
    expect(a.status).toBe("HANDED_OFF");
    expect((await prisma.package.findFirstOrThrow()).status).toBe("AWAITING_COLLECTION");
    expect(calls.some((c) => /pay/i.test(c.path))).toBe(false);
  });
});
