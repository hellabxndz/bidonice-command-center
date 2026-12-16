/**
 * TikTok Shop Open API endpoint registry — the ONLY place paths/versions are defined.
 *
 * VERIFICATION STATUS: the Partner Center documentation is JavaScript-rendered and could not be
 * retrieved automatically while this was built. Every entry is therefore `verified: false`
 * and must be checked against https://partner.tiktokshop.com/docv2 before enabling APPROVAL or
 * AUTOPILOT mode. Correct a path here and the whole system follows. The capability checker
 * probes each read endpoint against your real shop, so a wrong path shows up as an ERROR there.
 */
export type EndpointDef = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string; // may contain {placeholders}
  shopScoped: boolean; // requires shop_cipher
  docs: string; // Partner Center doc slug to verify against
  verified: boolean;
};

export const TT = {
  getAuthorizedShops: { method: "GET", path: "/authorization/202309/shops", shopScoped: false, docs: "get-authorized-shops-202309", verified: false },
  searchOrders: { method: "POST", path: "/order/202309/orders/search", shopScoped: true, docs: "get-order-list-202309", verified: false },
  getOrderDetail: { method: "GET", path: "/order/202309/orders", shopScoped: true, docs: "get-order-detail-202309", verified: false },
  searchProducts: { method: "POST", path: "/product/202309/products/search", shopScoped: true, docs: "search-products-202309", verified: false },
  getProduct: { method: "GET", path: "/product/202309/products/{product_id}", shopScoped: true, docs: "get-product-202309", verified: false },
  updateInventory: { method: "POST", path: "/product/202309/products/{product_id}/inventory/update", shopScoped: true, docs: "update-inventory-202309", verified: false },
  getWarehouses: { method: "GET", path: "/logistics/202309/warehouses", shopScoped: true, docs: "get-warehouse-list-202309", verified: false },
  searchPackages: { method: "POST", path: "/fulfillment/202309/packages/search", shopScoped: true, docs: "search-package-202309", verified: false },
  getPackageDetail: { method: "GET", path: "/fulfillment/202309/packages/{package_id}", shopScoped: true, docs: "get-package-detail-202309", verified: false },
  getEligibleShippingServices: { method: "POST", path: "/fulfillment/202309/orders/{order_id}/shipping_services/query", shopScoped: true, docs: "get-eligible-shipping-service-202309", verified: false },
  createPackages: { method: "POST", path: "/fulfillment/202309/packages", shopScoped: true, docs: "create-packages-202309", verified: false },
  getShippingDocument: { method: "GET", path: "/fulfillment/202309/packages/{package_id}/shipping_documents", shopScoped: true, docs: "get-package-shipping-document-202309", verified: false },
  searchCombinablePackages: { method: "GET", path: "/fulfillment/202309/combinable_packages/search", shopScoped: true, docs: "search-combinable-packages-202309", verified: false },
  combinePackages: { method: "POST", path: "/fulfillment/202309/packages/combine", shopScoped: true, docs: "combine-package-202309", verified: false },
  uncombinePackages: { method: "POST", path: "/fulfillment/202309/packages/{package_id}/uncombine", shopScoped: true, docs: "uncombine-packages-202309", verified: false },
  getTracking: { method: "GET", path: "/fulfillment/202309/orders/{order_id}/tracking", shopScoped: true, docs: "get-tracking-202309", verified: false },
  searchCancellations: { method: "POST", path: "/return_refund/202309/cancellations/search", shopScoped: true, docs: "search-cancellations-202309", verified: false },
  searchReturns: { method: "POST", path: "/return_refund/202309/returns/search", shopScoped: true, docs: "search-returns-202309", verified: false },
  getStatements: { method: "GET", path: "/finance/202309/statements", shopScoped: true, docs: "get-statements-202309", verified: false },
  getOrderStatementTransactions: { method: "GET", path: "/finance/202309/orders/{order_id}/statement_transactions", shopScoped: true, docs: "get-order-statement-transactions-202309", verified: false },
} as const satisfies Record<string, EndpointDef>;

export type EndpointName = keyof typeof TT;

/** Token endpoints live on the auth host, not the API host. Also unverified (see above). */
export const AUTH = {
  getToken: { path: "/api/v2/token/get", grantType: "authorized_code" },
  refreshToken: { path: "/api/v2/token/refresh", grantType: "refresh_token" },
  verified: false,
} as const;

/** Error codes the client treats specially. Unverified: adjust from the Partner Center error code table. */
export const TT_ERRORS = {
  rateLimitedHttpStatus: 429,
  expiredTokenCodes: [105002, 36004004],
  permissionDeniedCodes: [105005, 36004005, 36009003],
} as const;

/** Shipping document types requested from getShippingDocument. */
export const SHIPPING_DOCUMENT_TYPE = "SHIPPING_LABEL" as const;

export function unverifiedEndpoints(): string[] {
  return Object.entries(TT).filter(([, d]) => !d.verified).map(([k]) => k);
}
