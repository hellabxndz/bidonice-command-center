import { describe, expect, it } from "vitest";
import { domesticSourceReady, sourceSellableQuantity, supplierSkuForAssignment, type FulfillmentSource, type RoutingVariant, type RoutingBalance } from "@/server/inventory/routing-policy";

const now = Date.parse("2026-12-01T12:00:00Z");
const source: FulfillmentSource = {
  active: true, country: "US", isApprovedShipFrom: true, tiktokWarehouseId: "TTW-A", supplierId: "A",
  supplier: { active: true, integrationStatus: "ACTIVE", partnershipConfirmed: true, approvedForCustomerData: true },
};
const owned: RoutingVariant = { active: true, fulfillmentType: "OWNED", dropshipWarehouseId: null, supplierCatalogItem: null };
const dropship: RoutingVariant = { active: true, fulfillmentType: "DROPSHIP", dropshipWarehouseId: "warehouse-a", supplierCatalogItem: { supplierId: "A", stockUpdatedAt: new Date(now) } };
const balance: RoutingBalance = { warehouseId: "warehouse-a", onHand: 7, reserved: 2, warehouse: source };
const live = { live: true, now, maxStockAgeHours: 24 };
const demo = { ...live, live: false };

describe("supplier routing policy", () => {
  it("publishes only available authorized US owned stock in live mode", () => {
    expect(domesticSourceReady(source)).toBe(true);
    expect(sourceSellableQuantity(owned, balance, live)).toBe(5);
  });
  it.each([
    { ...source, active: false },
    { ...source, country: "CN" },
    { ...source, isApprovedShipFrom: false },
    { ...source, tiktokWarehouseId: null },
    { ...source, supplier: { ...source.supplier, active: false } },
    { ...source, supplier: { ...source.supplier, integrationStatus: "SANDBOX" } },
    { ...source, supplier: { ...source.supplier, partnershipConfirmed: false } },
    { ...source, supplier: { ...source.supplier, approvedForCustomerData: false } },
  ])("rejects a non-authorized source %#", warehouse => {
    expect(sourceSellableQuantity(owned, { ...balance, warehouse }, live)).toBe(0);
  });
  it("never publishes supplier-owned catalog stock in live mode", () => {
    expect(sourceSellableQuantity(dropship, balance, live)).toBe(0);
    expect(sourceSellableQuantity(dropship, balance, demo)).toBe(5);
  });
  it("blocks stale, missing and wrongly linked catalog stock", () => {
    expect(sourceSellableQuantity(dropship, balance, { ...demo, now: now + 25 * 3_600_000 })).toBe(0);
    expect(sourceSellableQuantity({ ...dropship, supplierCatalogItem: null }, balance, demo)).toBe(0);
    expect(sourceSellableQuantity(dropship, { ...balance, warehouseId: "warehouse-b" }, demo)).toBe(0);
    expect(sourceSellableQuantity(dropship, { ...balance, warehouse: { ...source, supplierId: "B" } }, demo)).toBe(0);
  });
  it("does not sell inactive variants or negative available quantity", () => {
    expect(sourceSellableQuantity({ ...owned, active: false }, balance, live)).toBe(0);
    expect(sourceSellableQuantity(owned, { ...balance, onHand: 1 }, live)).toBe(0);
  });
  it("only exposes supplier SKU to the supplier that owns it", () => {
    const item = { supplierId: "A", supplierSku: "sku-a" };
    expect(supplierSkuForAssignment(item, "A")).toBe("sku-a");
    expect(supplierSkuForAssignment(item, "B")).toBeNull();
    expect(supplierSkuForAssignment(null, "B")).toBeNull();
  });
});
