# TikTok Shop API setup

> **Important:** TikTok Shop Partner Center documentation is rendered by JavaScript and could not be
> read automatically while this was built. Every endpoint path, version and error code in
> `src/server/tiktok/endpoints.ts` is marked `verified: false`. Before leaving DEMO mode, verify each
> one against your Partner Center API reference and correct the registry (one file). Nothing in this
> app assumes your account has any particular API access: the capability checker tests it.

## 1. Create the app

1. Sign in to TikTok Shop Partner Center (US) with the account that will own the integration.
2. Create a **custom app for your own shop** (seller in-house app), region US.
3. Redirect / callback URL: `https://<your-domain>/api/tiktok/oauth/callback`.
4. Webhook URL: `https://<your-domain>/api/webhooks/tiktok`.
5. Copy the **App key** and **App secret** into Vercel (`TIKTOK_APP_KEY`, `TIKTOK_APP_SECRET`). If your authorization link uses a **service id**, set `TIKTOK_SERVICE_ID`.
6. If Partner Center shows different API, auth or authorization hosts for your region, set `TIKTOK_API_BASE`, `TIKTOK_AUTH_BASE`, `TIKTOK_AUTHORIZE_URL`.

## 2. Request API scopes

Request only what the app uses. Capability → endpoints used:

| Capability (Settings → TikTok) | Endpoints (registry names) | Needed for |
|---|---|---|
| authorization | getAuthorizedShops | connecting |
| orders.read | searchOrders, getOrderDetail | order intake, reconciliation |
| products.read | searchProducts, getProduct | SKU mapping |
| inventory.write | updateInventory | pushing owned stock to TikTok |
| logistics.warehouses | getWarehouses | ship-from mapping |
| fulfillment.combine | searchCombinablePackages, combinePackages, uncombinePackages, searchPackages, getPackageDetail | consolidation |
| fulfillment.labels | getEligibleShippingServices, createPackages, getShippingDocument | TikTok Shipping labels |
| fulfillment.tracking | getTracking | carrier status |
| aftersales.read | searchCancellations, searchReturns | cancellations, returns, refunds (read-only; decisions are made in Seller Center) |
| finance.read | getStatements, getOrderStatementTransactions | realized profit |

Write capabilities (inventory update, label purchase, combine) cannot be probed without side effects;
the checker marks them *inferred* from the matching read capability. Verify them manually in step 5.

## 3. Webhook subscriptions

Subscribe to (type numbers per the code; verify in Partner Center): 1 ORDER_STATUS_CHANGE,
2 REVERSE_ORDER_STATUS_CHANGE, 3 RECIPIENT_ADDRESS_UPDATE, 4 PACKAGE_UPDATE, 5 PRODUCT_STATUS_CHANGE,
6 SELLER_DEAUTHORIZATION, 7 UPCOMING_AUTHORIZATION_EXPIRATION, 11 CANCELLATION_STATUS_CHANGE,
12 RETURN_STATUS_CHANGE.

Signature verification implemented: `Authorization` header = hex HMAC-SHA256(app_secret, app_key + raw body).
**Verify this scheme against the Partner Center webhook guide.** If it differs, update
`src/server/tiktok/webhook.ts`; a mismatch shows up as `webhook.signature_invalid` audit entries and
TikTok retries. Webhooks are hints only: every event triggers a fresh order fetch, and a 15-minute
reconciliation job catches anything missed.

## 4. Connect the shop

Settings → **Connect TikTok Shop** (owner). After authorizing, tokens are stored encrypted, the
authorized shop(s) are discovered, and a capability check and warehouse sync run automatically.
Token refresh is automatic; an alert is raised before the refresh token expires.

## 5. Verify endpoints (required before APPROVAL mode)

For each registry entry: open the doc slug in `endpoints.ts` → confirm method, path, version, request
and response field names → correct the registry if needed → set `verified: true`. Then:

1. Settings → **Check capabilities** → every needed capability APPROVED (no ERROR).
2. **Sync products** → TikTok SKUs appear; map each to your variants on Products.
3. **Sync warehouses** → map each TikTok warehouse to the supplier warehouse on the supplier page.
4. Follow `INTEGRATION_VERIFICATION_CHECKLIST.md` for the write paths (one real test order).

## 6. Data policy

Customer addresses are stored encrypted, shown only to the owner on demand (audited), shared with
suppliers only via the TikTok shipping label for orders assigned to them, and deleted after the
retention period (Settings). Tokens are never sent to the browser or logs.
