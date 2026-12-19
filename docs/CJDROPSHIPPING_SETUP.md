# CJdropshipping connector

**Status: implemented from CJ's official API 2.0 documentation; NOT yet verified against a real CJ
account.** Every capability shows "Documented, not yet verified" in the app until a supervised test
succeeds. No CJ order is ever paid automatically.

Source: developers.cjdropshipping.com (API 2.0), read December 2026. Items marked † came from a summary
of truncated doc pages — re-check them in the docs during onboarding.

## What it does

| Function | CJ endpoint (API 2.0) | Notes |
|---|---|---|
| Authentication | `POST /authentication/getAccessToken` `{apiKey}`; `POST /authentication/refreshAccessToken` | Token (180 days) stored encrypted; refreshed automatically; one re-auth on code 1600001 |
| Inventory sync | `GET /product/stock/queryBySku?sku=` | Only **US-warehouse** stock is counted (China stock cannot serve TikTok US orders). 10 points per call; refreshes up to 40 SKUs per run, oldest first |
| Cost sync | `GET /product/query?variantSku=` → `variantSellPrice` | Daily; a price change re-checks minimum profitable prices |
| Order submission | `POST /shopping/order/createOrderV3` | **Creates only — never pays.** Order number `BOI-<assignment>` makes retries idempotent (CJ returns the existing order). TikTok platform logistics: `platform` (default `tiktok_us`), `shopLogisticsType: 1`, `storageId` |
| Payment | — | Deliberately not implemented. You pay the order in your CJ account; the app alerts you |
| Label transfer | `POST /shopping/order/uploadWaybillInfo` † (multipart: orderId, cjOrderId, cjShippingCompanyName, trackNumber, waybillFile) | Runs once, after the CJ order is paid (CJ's warehouse waits for the waybill) |
| Status | `GET /shopping/order/getOrderDetail?orderId=` | Polled every 10 min: unpaid → payment alert; UNSHIPPED → label upload + acknowledged; SHIPPED → handed off; CANCELLED → flagged |
| Tracking | TikTok carrier scans | The label is TikTok's; "shipped" only after a real scan |
| Cancellation | `DELETE /shopping/order/deleteOrder` (CREATED/IN_CART), `POST /shopping/order/cancel` † (UNPAID) | Paid CJ orders cannot be cancelled via the API — the app tells you to contact CJ |
| Webhooks | `/api/suppliers/<slug>/connector-webhook` | Signature `sign` = Base64(HMAC-SHA256(openId, raw body)); a verified event triggers a fresh status/stock read |

Rate limits and errors handled: per-user QPS (≤1 req/s at level 0–1), daily points (HTTP 429 / 1600200 /
1600201 → retried later), 1600005 wrong API key, 1604000 insufficient balance, 1600014 API access
suspended (no transactions in 30 days).

## What you need to provide

1. A CJdropshipping account with **US warehouse** stock for the items you sell.
2. **CJ API key** (CJ → account → API). Stored encrypted.
3. **CJ US warehouse storage ID** (`storageId`) — required for TikTok platform-logistics orders.
4. **Logistics name** CJ expects for platform logistics from that warehouse, and the **carrier name**
   for label upload (from CJ's `logisticsBrandList`).
5. Confirmation of the correct **platform** value for a US TikTok Shop seller (`tiktok_us` or
   `tiktok_us_cross`; the docs list both without distinguishing them).
6. CJ's US warehouse **listed as a warehouse in your TikTok Seller Center** and mapped in BidOnIce.
7. Written confirmation from CJ that they ship your TikTok orders from that US warehouse on TikTok's
   label, in plain packaging, within TikTok's handling time.

## Setup in the app

1. Suppliers → add "CJdropshipping" → profile, US warehouse (map + approve), catalog items with CJ
   **variant SKUs** as the supplier SKU.
2. Connector card → **CJdropshipping (API 2.0)** → save once → fill in settings → **Test connection**
   (checks the API key only).
3. Optional: CJ sandbox orders — set "CJ sandbox orders" to 1 (CJ simulates payment and logistics).
4. Inventory sync → source **Supplier's connector API**.
5. Products → Supplier sources → add the CJ item as a source (standby first).
6. Run one supervised order in APPROVAL mode (see `INTEGRATION_VERIFICATION_CHECKLIST.md`, section F2).
