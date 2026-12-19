/**
 * Shared, fail-closed rules for order routing, inventory publication, label purchase and dispatch.
 *
 * TikTok Shop US (Seller University, Dec 2026): cross-border orders are not permitted on the US
 * platform; TikTok Shipping is for US domestic warehouses only; sellers may ship from their own or
 * third-party warehouses, which must be listed in Seller Center; each order must ship from the
 * warehouse TikTok assigned to it. So a LIVE order may only be routed to an active, approved, US,
 * Seller-Center-mapped warehouse of an onboarded supplier — owned stock or a supplier's own stock.
 * Supplier catalog stock is never BidOnIce-owned inventory; it is tracked separately.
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

export type RoutingOffer = {
  warehouseId: string;
  status: string; // ACTIVE | STANDBY | DISABLED
  catalogItem: { supplierId: string; stockUpdatedAt: Date | null };
};

export type RoutingVariant = {
  active: boolean;
  fulfillmentType: string;
  offers: RoutingOffer[];
};

export type RoutingBalance = {
  warehouseId: string;
  onHand: number;
  reserved: number;
  warehouse: FulfillmentSource;
};

/** The ACTIVE supplier source that may sell this SKU at this warehouse, if any. */
export function activeOfferAt(variant: RoutingVariant, balance: RoutingBalance): RoutingOffer | null {
  return variant.offers.find((o) => o.status === "ACTIVE" && o.warehouseId === balance.warehouseId && o.catalogItem.supplierId === balance.warehouse.supplierId) ?? null;
}

export function sourceSellableQuantity(
  variant: RoutingVariant,
  balance: RoutingBalance,
  opts: { live: boolean; maxStockAgeHours: number; now: number },
): number {
  const w = balance.warehouse;
  if (!variant.active || !w.active || !w.supplier.active) return 0;
  if (opts.live && !domesticSourceReady(w)) return 0;
  if (variant.fulfillmentType === "DROPSHIP") {
    const offer = activeOfferAt(variant, balance);
    if (!offer || !offer.catalogItem.stockUpdatedAt) return 0;
    if (opts.maxStockAgeHours > 0 && opts.now - offer.catalogItem.stockUpdatedAt.getTime() > opts.maxStockAgeHours * 3_600_000) return 0;
  }
  return Math.max(0, balance.onHand - balance.reserved);
}

/** A catalog SKU belongs to its supplier. Never send one supplier's SKU to a different partner. */
export function supplierSkuForAssignment(item: { supplierId: string; supplierSku: string } | null, supplierId: string) {
  return item?.supplierId === supplierId ? item.supplierSku : null;
}
