import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { clock, HOUR, MINUTE } from "@/lib/clock";
import { setDropship, staleDropshipStockAlerts, updateSupplierStock, remirrorSupplier } from "@/server/inventory/dropship";
import { assertPublicHttps, countsFromCsv, countsFromJson, enqueueDueStockFeeds, parseCsv, saveFeedConfig, syncSupplierStockFeed } from "@/server/suppliers/stock-feed";
import { drain, nextOrderId, placeOrder, resetDb, seedFixture, type Fixture } from "./helpers";

let f: Fixture;
let ring: string; // dropship variant id for supplier SKU EV-RING-7
let chain: string; // dropship variant id for supplier SKU EV-CHAIN-20

beforeEach(async () => {
  await resetDb();
  f = await seedFixture();
  for (const [sku, vsku, tt] of [["EV-RING-7", "DS-RING-7", "TTS-DS-1"], ["EV-CHAIN-20", "DS-CHAIN-20", "TTS-DS-2"]] as const) {
    const item = await prisma.supplierCatalogItem.create({ data: { supplierId: f.supA.id, supplierSku: sku, name: sku, wholesaleCostCents: 900 } });
    const v = await prisma.productVariant.create({ data: { productId: f.product.id, sku: vsku, tiktokSkuId: tt, title: vsku, wholesaleCostCents: 0, listPriceCents: 3500, weightGrams: 15 } });
    await setDropship(f.owner.id, { variantId: v.id, catalogItemId: item.id, warehouseId: f.whA.id });
    if (sku === "EV-RING-7") ring = v.id; else chain = v.id;
  }
});
afterEach(() => vi.restoreAllMocks());

const onHand = async (variantId: string) => (await prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId, warehouseId: f.whA.id } } })).onHand;
function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => handler(String(input), init));
}
const csv = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/csv" } });

describe("feed parsing", () => {
  it("parses CSV with quotes, BOM, semicolons and summed duplicate rows", () => {
    expect(parseCsv('\uFEFFsku,qty\n"A,1",5\r\nB,"7"\n')).toEqual([["sku", "qty"], ["A,1", "5"], ["B", "7"]]);
    const p = countsFromCsv("Item;Stock;Location\nEV-1;3;LA\nEV-1;2;NY\nEV-2;abc;LA\n;4;LA\n", "item", "STOCK");
    expect([...p.counts]).toEqual([["EV-1", 5]]);
    expect(p.skipped).toBe(2);
    expect(() => countsFromCsv("a,b\n1,2", "sku", "qty")).toThrow(/columns not found/);
  });

  it("parses JSON feeds with nested paths", () => {
    const p = countsFromJson(JSON.stringify({ data: { items: [{ id: { sku: "EV-1" }, stock: { available: 4 } }, { id: { sku: "EV-2" }, stock: { available: "-3" } }] } }), "id.sku", "stock.available", "data.items");
    expect([...p.counts]).toEqual([["EV-1", 4], ["EV-2", 0]]);
  });

  it("only allows public HTTPS feed URLs", () => {
    expect(() => assertPublicHttps("http://example.com/feed.csv")).toThrow(/HTTPS/);
    for (const u of ["https://localhost/x", "https://127.0.0.1/x", "https://10.0.0.5/x", "https://192.168.1.2/x", "https://169.254.169.254/latest", "https://metadata.internal/x"]) {
      expect(() => assertPublicHttps(u)).toThrow(/public host/);
    }
    expect(assertPublicHttps("https://docs.google.com/spreadsheets/d/e/x/pub?output=csv").hostname).toBe("docs.google.com");
  });
});

describe("automatic supplier inventory sync", () => {
  async function configureCsv(extra: { bufferUnits?: number } = {}) {
    await saveFeedConfig(f.owner.id, f.supA.id, { type: "CSV_URL", url: "https://feeds.example.com/stock.csv", skuField: "sku", qtyField: "qty", authHeader: "X-Api-Key", authValue: "secret-key" }, { intervalMinutes: 15, bufferUnits: extra.bufferUnits ?? 0 });
  }

  it("pulls a CSV feed, matches by supplier SKU, zeroes dropship items missing from the feed, and reports unknown SKUs", async () => {
    await configureCsv();
    await updateSupplierStock({ catalogItemId: (await prisma.supplierCatalogItem.findFirstOrThrow({ where: { supplierSku: "EV-CHAIN-20" } })).id, quantity: 9, via: "STAFF" });
    const spy = mockFetch(() => csv("sku,qty\nEV-RING-7,6\nNOT-OURS,50\n"));
    const r = await syncSupplierStockFeed(f.supA.id);
    expect(r.ok).toBe(true);
    expect(await onHand(ring)).toBe(6);
    expect(await onHand(chain)).toBe(0); // missing from a full feed → sold out
    const headers = spy.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers["X-Api-Key"]).toBe("secret-key");
    const s = await prisma.supplier.findUniqueOrThrow({ where: { id: f.supA.id } });
    expect(s.lastStockSyncOk).toBe(true);
    expect(s.lastStockSyncMessage).toMatch(/1 matched.*missing → 0 \(EV-CHAIN-20\)/);
    // The stored config is encrypted, never plain text.
    expect(s.stockFeedConfigEnc).not.toContain("secret-key");
  });

  it("applies the safety buffer and never sells into it", async () => {
    await configureCsv({ bufferUnits: 2 });
    mockFetch(() => csv("sku,qty\nEV-RING-7,3\nEV-CHAIN-20,1\n"));
    await syncSupplierStockFeed(f.supA.id);
    expect(await onHand(ring)).toBe(1); // 3 reported - 2 held back
    expect(await onHand(chain)).toBe(0);
    for (let i = 0; i < 2; i++) {
      const id = nextOrderId();
      await placeOrder(f, { orderId: id, buyer: `b${i}`, items: [{ lineItemId: `${id}-1`, skuId: "TTS-DS-1", sellerSku: "DS-RING-7", productName: "ring", priceCents: 3500 }] });
    }
    await drain();
    expect((await prisma.order.findMany()).map((o) => o.internalStatus).sort()).toEqual(["NEEDS_ATTENTION", "READY_TO_FULFILL"]);
    // Lowering the buffer takes effect immediately.
    await prisma.supplier.update({ where: { id: f.supA.id }, data: { stockBufferUnits: 0 } });
    await remirrorSupplier(f.supA.id);
    expect(await onHand(ring)).toBe(3);
  });

  it("keeps the last good counts when a sync fails, records why, and alerts after repeated failures", async () => {
    await configureCsv();
    mockFetch(() => csv("sku,qty\nEV-RING-7,8\nEV-CHAIN-20,2\n"));
    await syncSupplierStockFeed(f.supA.id);
    vi.restoreAllMocks();
    mockFetch(() => new Response("nope", { status: 503 }));
    for (let i = 0; i < 3; i++) expect((await syncSupplierStockFeed(f.supA.id)).ok).toBe(false);
    expect(await onHand(ring)).toBe(8);
    const s = await prisma.supplier.findUniqueOrThrow({ where: { id: f.supA.id } });
    expect(s.stockSyncFailures).toBe(3);
    expect(s.lastStockSyncMessage).toMatch(/HTTP 503/);
    expect(await prisma.notification.count({ where: { type: "dropship.sync_failed" } })).toBe(1);
  });

  it("stops selling when counts are older than the max age, and resumes on the next good sync", async () => {
    await configureCsv();
    mockFetch(() => csv("sku,qty\nEV-RING-7,5\nEV-CHAIN-20,5\n"));
    await syncSupplierStockFeed(f.supA.id);
    clock.advance(13 * HOUR);
    await staleDropshipStockAlerts();
    expect(await onHand(ring)).toBe(5); // aging: warning only
    expect(await prisma.notification.count({ where: { type: "dropship.stock_stale" } })).toBe(1);
    clock.advance(12 * HOUR);
    await staleDropshipStockAlerts();
    expect(await onHand(ring)).toBe(0); // paused
    expect(await prisma.notification.count({ where: { type: "dropship.stock_paused", severity: "CRITICAL" } })).toBe(1);
    await syncSupplierStockFeed(f.supA.id);
    expect(await onHand(ring)).toBe(5); // fresh data → selling again
  });

  it("does not pause units already committed to paid orders", async () => {
    await configureCsv();
    mockFetch(() => csv("sku,qty\nEV-RING-7,2\nEV-CHAIN-20,0\n"));
    await syncSupplierStockFeed(f.supA.id);
    const id = nextOrderId();
    await placeOrder(f, { orderId: id, items: [{ lineItemId: `${id}-1`, skuId: "TTS-DS-1", sellerSku: "DS-RING-7", productName: "ring", priceCents: 3500 }] });
    await drain();
    clock.advance(25 * HOUR);
    await staleDropshipStockAlerts();
    const b = await prisma.inventoryBalance.findUniqueOrThrow({ where: { variantId_warehouseId: { variantId: ring, warehouseId: f.whA.id } } });
    expect(b.reserved).toBe(1);
    expect(b.onHand).toBe(1); // nothing new sells, the paid order keeps its unit
  });

  it("reads a Shopify store with the client-credentials grant and paginates variants", async () => {
    await saveFeedConfig(f.owner.id, f.supA.id, { type: "SHOPIFY", shopDomain: "https://Supplier-Store.myshopify.com/admin", clientId: "cid", clientSecret: "csecret" }, { intervalMinutes: 15, bufferUnits: 0 });
    const seen: string[] = [];
    mockFetch(async (url, init) => {
      seen.push(url);
      if (url.endsWith("/admin/oauth/access_token")) {
        expect(String(init?.body)).toContain("grant_type=client_credentials");
        return Response.json({ access_token: "tok-123", expires_in: 86399 });
      }
      expect((init?.headers as Record<string, string>)["X-Shopify-Access-Token"]).toBe("tok-123");
      const after = JSON.parse(String(init?.body)).variables.after;
      return after
        ? Response.json({ data: { productVariants: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ sku: "EV-CHAIN-20", inventoryQuantity: 4 }, { sku: null, inventoryQuantity: 9 }] } } })
        : Response.json({ data: { productVariants: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ sku: "EV-RING-7", inventoryQuantity: 11 }] } } });
    });
    const r = await syncSupplierStockFeed(f.supA.id);
    expect(r.ok).toBe(true);
    expect(seen[0]).toBe("https://supplier-store.myshopify.com/admin/oauth/access_token");
    expect(seen[1]).toBe("https://supplier-store.myshopify.com/admin/api/2026-10/graphql.json");
    expect(seen).toHaveLength(3);
    expect(await onHand(ring)).toBe(11);
    expect(await onHand(chain)).toBe(4);
  });

  it("explains Shopify permission problems instead of failing silently", async () => {
    await saveFeedConfig(f.owner.id, f.supA.id, { type: "SHOPIFY", shopDomain: "supplier.myshopify.com", accessToken: "shpat_x" }, { intervalMinutes: 15, bufferUnits: 0 });
    mockFetch(() => new Response("{}", { status: 403 }));
    const r = await syncSupplierStockFeed(f.supA.id);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/read_products and read_inventory/);
  });

  it("queues each supplier when its interval has elapsed", async () => {
    await configureCsv();
    expect(await enqueueDueStockFeeds()).toBe(1);
    expect(await enqueueDueStockFeeds()).toBe(0); // coalesced while pending
    mockFetch(() => csv("sku,qty\nEV-RING-7,1\nEV-CHAIN-20,1\n"));
    await drain();
    expect(await enqueueDueStockFeeds()).toBe(0); // just synced
    clock.advance(16 * MINUTE);
    expect(await enqueueDueStockFeeds()).toBe(1);
  });

  it("rejects unsafe or incomplete configurations", async () => {
    await expect(saveFeedConfig(f.owner.id, f.supA.id, { type: "CSV_URL", url: "http://x.com/a.csv", skuField: "sku", qtyField: "qty" }, { intervalMinutes: 15, bufferUnits: 0 })).rejects.toThrow(/HTTPS/);
    await expect(saveFeedConfig(f.owner.id, f.supA.id, { type: "SHOPIFY", shopDomain: "evil.com" }, { intervalMinutes: 15, bufferUnits: 0 })).rejects.toThrow(/myshopify/);
    await expect(saveFeedConfig(f.owner.id, f.supA.id, { type: "SHOPIFY", shopDomain: "a.myshopify.com" }, { intervalMinutes: 15, bufferUnits: 0 })).rejects.toThrow(/client ID/);
    await expect(saveFeedConfig(f.owner.id, f.supA.id, null, { intervalMinutes: 1, bufferUnits: 0 })).rejects.toThrow(/interval/);
  });
});
