/** Shared, fail-closed rules for order routing and inventory publication.
 * Supplier catalog stock is not BidOnIce-owned inventory. US-local production sales
 * require owned stock at an authorized domestic fulfillment location.
 * Sandbox may exercise the supplier-stock flow without publishing or shipping real orders.
 */
export type FulfillmentSource = {
  active: boolean;
  country: string;
  isApprovedShipFrom: boolean;
  tiktokWarehouseId: string | null;
  supplierId: string;
  supplier: {
    active: boolean;
    integrationStatus: string;
    partnershipConfirmed: boolean;
    approvedForCustomerData: boolean;
  };
};

export function domesticSourceReady(source: FulfillmentSource): boolean {
  return source.active && source.country.trim().toUpperCase() === "US"
    && source.isApprovedShipFrom && Boolean(source.tiktokWarehouseId)
    && source.supplier.active && source.supplier.integrationStatus === "ACTIVE"
    && source.supplier.partnershipConfirmed && source.supplier.approvedForCustomerData;
}

export type RoutingVariant = {
  active: boolean;
  fulfillmentType: string;
  dropshipWarehouseId: string | null;
  supplierCatalogItem: { supplierId: string; stockUpdatedAt: Date | null } | null;
};

export type RoutingBalance = {
  warehouseId: string;
  onHand: number;
  reserved: number;
  warehouse: FulfillmentSource;
};

export function sourceSellableQuantity(
  variant: RoutingVariant,
  balance: RoutingBalance,
  opts: { live: boolean; maxStockAgeHours: number; now: number },
): number {
  const w = balance.warehouse;
  if (!variant.active || !w.active || !w.supplier.active) return 0;
  if (opts.live && (!domesticSourceReady(w) || variant.fulfillmentType !== "OWNED")) return 0;
  if (variant.fulfillmentType === "DROPSHIP") {
    const item = variant.supplierCatalogItem;
    if (balance.warehouseId !== variant.dropshipWarehouseId || !item || item.supplierId !== w.supplierId || !item.stockUpdatedAt) return 0;
    if (opts.maxStockAgeHours > 0 && opts.now - item.stockUpdatedAt.getTime() > opts.maxStockAgeHours * 3_600_000) return 0;
  }
  return Math.max(0, balance.onHand - balance.reserved);
}

/** A catalog SKU belongs to its supplier. Never send a default supplier's SKU to a different partner. */
export function supplierSkuForAssignment(item: { supplierId: string; supplierSku: string } | null, supplierId: string) {
  return item?.supplierId === supplierId ? item.supplierSku : null;
}
