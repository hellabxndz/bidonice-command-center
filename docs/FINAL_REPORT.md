# BidOnIce Command Center — implementation report (Dec 19, 2026)

Scope: fix deployments, review draft PR #1, make the backend supplier-independent (multi-supplier
sourcing, routing, inventory sync, connectors incl. CJdropshipping), financial intelligence, dashboard,
and verify at 200 and 1,000 daily sales. **No integration is claimed production-ready**: everything was
tested against the sandbox and mocked supplier APIs; nothing real was ordered, charged or shipped.

## 1. Deployment

The failed Vercel deployment was the **preview build of the codex branch**; production was healthy.

| Cause | Fix |
|---|---|
| `Connection url is empty`: database variables exist only for production (intentional), but every build ran `prisma migrate deploy` | `scripts/vercel-build.mjs`: migrations run only against the environment's own database; production without one fails loudly. Previews now use a separate, **empty** Neon database (`bidonice_preview`) with their own secrets — never production data |
| `engines.node ">=20.9"` made Vercel ignore the 22.x setting and build on **Node 26** (production too) | Pinned `22.x` (the tested version) |
| npm 12 **blocks** install scripts not in `allowScripts` (Prisma's schema engine depends on them) | Approved only `@prisma/engines`, `prisma`, `esbuild` |
| `npm warn Unknown env config "cache-dir"` | From Vercel's build image; harmless, not project config |

Verified: preview build on Node 22 applied all migrations to the preview database and compiled.

## 2. Draft PR #1 (`codex/multi-supplier-routing-guards`)

Merged, after running what the PR had not (type check, tests, build). **Kept:** shared fail-closed routing
policy; TikTok's assigned warehouse is binding and real orders need a mapped shop warehouse; safe
re-reservation after a rollback; conflicting TikTok/seller SKU mappings stopped; supplier SKU only sent to
its own supplier; ineligible balances published to TikTok as zero; stale stock blocked at routing.
**Changed:** its rule "real orders may use owned stock only" — stricter than TikTok's actual US policy and
it would have blocked domestic dropship — replaced by the verified policy below. One test rewritten for
the binding-warehouse rule.

## 3. TikTok Shop US policy (official Seller University pages, updated Dec 10–18, 2026)

- Cross-border orders are not permitted on the US platform; TikTok Shipping is for US domestic warehouses.
- Sellers ship from their own **or third-party** warehouses; warehouses must be listed in Seller Center;
  each order ships from the warehouse TikTok assigns (mismatch fee planned early 2027).
- Standard delivery within 6 business days, 95% on time.
- Auctions: moissanite/diamond simulants (incl. CZ) not allowed; new fashion jewelry not an eligible category.
- No official US page found prohibiting a US supplier shipping your TikTok orders (the "dropshipping is not
  permitted" page found is labelled Vietnam).

Enforced: live orders route only to active, approved, **US**, Seller-Center-mapped warehouses of onboarded
suppliers, and only to the TikTok-assigned warehouse. China warehouses never receive TikTok US orders.

## 4. Supplier-independent architecture

- **Suppliers as data:** contact, country, integration method + connector, catalog (their SKUs, wholesale
  prices, stock), per-package fulfillment/shipping/packaging fees, warehouses (with country, TikTok
  mapping, approval), processing time, MOQ, return/replacement policies, reliability metrics, integration
  status. Adding a supplier needs no code.
- **Supplier sources per SKU (`SupplierOffer`):** a SKU can be sourced from owned stock or several
  suppliers. ACTIVE sources sell; STANDBY sources are compared. **Switch to this supplier** is one click;
  orders already placed keep their supplier. Side-by-side comparison: unit cost, fees, minimum profitable
  price, profit at list, stock freshness, live eligibility, reliability.
- **Routing:** paid + eligible orders only (bids never fulfil) → exact SKU (conflicting mappings stop) →
  ACTIVE source at the TikTok-assigned warehouse → conditional reservation → consolidation → TikTok label
  (one per package, duplicate-proof) → supplier dispatch (atomic, idempotent) → acknowledgement → carrier
  scans → actual profit from settlement. An unfulfillable line is **flagged for review**, never
  substituted. Orders spanning suppliers split into one package per supplier.
- **Inventory:** owned stock and supplier-reported stock kept separate. Sources: supplier REST API (JSON
  feed with auth), signed webhooks, CSV feeds, JSON feeds, Google Sheets, Shopify, supplier connectors
  (CJ), portal and manual updates. Configurable interval, per-supplier safety buffer, low-stock alerts,
  stale-stock warning and automatic pause, oversell protection, committed units never removed.
- **Connectors:** one standard interface with capability flags (product/inventory/cost sync, order
  submit/ack, label transfer, tracking, cancel, status). "Generic" covers any supplier through portal /
  webhook / REST / file / manual. **CJdropshipping** connector built only from CJ's official API 2.0 docs
  (`CJDROPSHIPPING_SETUP.md`): creates orders without paying, uploads TikTok labels after you pay, polls
  status, US-warehouse stock, costs, signed webhooks. Shown as "documented, not yet verified".

## 5. Financial intelligence

- Profit per order: price, discounts, product cost of the actual source, supplier shipping/fulfillment/
  packaging fees, label, TikTok fees, refunds, return shipping; tax excluded; estimated vs settled.
- **Minimum profitable price calculator** (Finances): exact in cents, profit and margin targets. Example:
  $0.71 product + $3.50 fulfillment, 6% fees, $3.00 profit → **$7.67**.
- Per-SKU minimum price and flags ("starting bid too low"), daily and after supplier price changes.
- Cash position: TikTok payouts pending, paid out (30d), owed to each supplier (with payments ledger),
  coming due for unshipped orders, working-capital gap.

## 6. Dashboard

Overview: sales (24h), estimated profit (24h), actual profit (30d), payouts pending, awaiting
fulfillment, one "needs your attention" list (approvals, unfulfillable orders, delivery problems,
supplier payments due, late acknowledgements, paused stale stock, below-minimum SKUs, failed jobs),
automation status, supplier performance. Mobile: no horizontal overflow.

## 7. Verification

| Check | Result |
|---|---|
| Test suite | **155/155 pass** (15 files) |
| Type check / production build | clean / succeeds |
| Multi-supplier orders | split per supplier, each supplier sees only its items and own SKU codes |
| Simultaneous purchases | 20 buyers for the last 5 units → exactly 5 reserved, 15 flagged, no oversell |
| Duplicate webhooks | 10 identical deliveries at once → 1 event, 1 order, 1 reservation |
| Overlapping dispatch | 5 at once → exactly 1 supplier order (failed before today's fix) |
| Expired/invalid credentials | TikTok token expiry alerts; CJ expired token re-authenticates once; wrong key explained |
| Unavailable supplier / API | retries with backoff; rate limits don't consume attempts; failures alert |
| 240 sales, 1 supplier | 13/13 invariants |
| **200 daily sales, 2 suppliers** | **13/13**: 136 orders, 87 labels, profit exact |
| **1,000 daily sales, 2 suppliers** | **13/13**: 707 orders, 81 split across suppliers, 419 labels, 0 duplicate labels, 0 oversell, estimated and settled profit exact, 0 dead jobs |
| Migrations | 7, all additive; `supplier_offers` backfills existing dropship links; no DROP/DELETE |
| Real orders / charges during testing | none (DEMO mode, sandbox gateway, mocked supplier HTTP) |

### Bugs found and fixed while verifying

1. **Duplicate supplier orders** when dispatches overlap → atomic claim (+ CJ order-number idempotency).
2. **Wasted labels at 1,000 orders/day**: combining a TikTok package that also held another supplier's item
   stranded that supplier's package → never combine shared packages; separate only the shared part.
3. **A supplier could never receive its label** (package lost its TikTok id after a split) → labelled
   TikTok package is authoritative; real conflicts alert. New invariant "every label reaches its supplier".
4. **Settlements lagged at scale** (200 per run; cancelled orders clogged the queue) → full paging.
5. Recovered-after-timeout labels and earlier fixes remain covered by tests.

## 8. Still blocked (cannot be completed by code)

1. TikTok API access: developer app approval and scopes; the 20 endpoint definitions, token flow and
   webhook signature must be verified against your Partner Center docs (JS-only, not readable here).
2. CJdropshipping: untested with a real account; label-upload and cancel request bodies came from
   summarised doc pages; platform value (`tiktok_us` vs `tiktok_us_cross`) unconfirmed.
3. Live orders mixing different suppliers' warehouses are flagged for review until TikTok's per-package
   warehouse data for split orders is verified.
4. Supplier agreements (no supplier is a confirmed partner); suppliers' US warehouses listed in Seller Center.
5. One supervised real order per integration before APPROVAL → AUTOPILOT.

## 9. What you need to provide to activate

**TikTok Shop:** approved Partner Center app (App Key; App Secret via the secure form), scopes for orders,
products, logistics/fulfillment, returns, finance; webhook subscription; your US warehouses listed.

**CJdropshipping:** CJ API key, US warehouse storage ID, logistics name and carrier name for platform
logistics, confirmation of the platform value, CJ's US warehouse listed in Seller Center, CJ's written OK
to ship your TikTok orders on TikTok labels in plain packaging.

**NUOYA and other suppliers:** written agreement; US warehouse address (listed in Seller Center); catalog
with their SKUs and prices; one stock source (CSV/JSON feed URL, Google Sheet, Shopify app credentials, or
API docs); order method (portal logins, webhook URL, or REST API docs). If a supplier only ships from
outside the US, TikTok US orders need that stock in a US warehouse first (e.g. a US 3PL).

**Business settings:** minimum profit per order and margin, typical label cost, safety buffers, max stock
age, spending limits for AUTOPILOT.
