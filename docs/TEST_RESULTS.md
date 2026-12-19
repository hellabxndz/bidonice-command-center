# Test results

Run date: 2026-12-19 · Environment: local PostgreSQL 16, Node 22 · Command: `npm test`

> All integration tests run against the **sandbox** TikTok gateway and simulated suppliers on a disposable
> database. They prove the system's logic and safety rules. **They are not live production tests**: no real
> TikTok API, label, carrier or supplier was contacted. Real-integration verification is in
> `INTEGRATION_VERIFICATION_CHECKLIST.md`.

**Result: 155 tests, 155 passed, 0 failed, across 15 files.**

## Other checks

| Check | Result |
|---|---|
| `tsc --noEmit` | clean |
| `next build` (production) | succeeds; 27 routes |
| `prisma validate` / `migrate deploy` | OK; 4 migrations |
| Playwright smoke test (production server) | all 10 sections + portal render with no errors; sandbox orders → consolidation; LIVE start; job run |
| Playwright end-to-end (production server, DEMO) | simulated label → supplier portal label download (watermarked PDF, `no-store`) → acknowledge → packed → hand-off (AWAITING COLLECTION, not shipped) → simulated carrier scans → IN TRANSIT → DELIVERED; 4-order consolidated package delivered all 4 orders |
| Playwright dropship flow (production build) | supplier catalog item → new SKU → Make dropship (cost taken from supplier) → supplier stock shown separately on Inventory → supplier updates count in portal Stock page (no prices shown) → count reflected on supplier page |
| Inventory sync UI with a real HTTPS feed | wrong column names → clear error listing the feed's columns; correct columns → synced, dropship item missing from feed set to 0; Sync now; plain-HTTP URL refused; supplier portal shows sync status |
| Mobile viewport (iPhone 13) | no horizontal overflow on Overview / Shipping |
| Role isolation smoke test (real HTTP) | partner confined to /portal, foreign label/export → 404; host blocked from finance/orders/settings; anonymous API → 401 |
| Client bundle scan | no secrets or server modules in `.next/static`; one client component |
| Backup → restore → verify | OK (4 migrations, constraints intact) |
| `npm run simulate` (240 sales, 1 supplier) | 13/13 invariants PASS — `SIMULATION_REPORT.md` |
| Simulation: 200 daily sales, 2 suppliers (owned + dropship) | 13/13 PASS — `SIMULATION_200_MULTI_SUPPLIER.md` |
| Simulation: 1,000 daily sales, 2 suppliers | 13/13 PASS (707 orders, 81 split across suppliers, 419 labels, 0 duplicates, profit exact) — `SIMULATION_1000_MULTI_SUPPLIER.md` |
| Production build / migrations | build OK on Node 22; 7 migrations, all additive; supplier_offers backfills existing dropship links |

## Issues found and fixed during testing (Dec 19 work)

- **Duplicate supplier orders under contention** — five overlapping dispatches of one package all sent it
  (proved by test). Fixed with an atomic claim on the assignment.
- **Wasted labels at 1,000 orders/day** — consolidation combined a TikTok package that also held another
  supplier's item, leaving that supplier's package on an emptied TikTok package (an extra, useless label).
  Fixed: such packages are never combined; only the shared part is separated, the rest still combines.
- **A supplier could never receive its label** — after a split, a labelled package could end up without
  its TikTok package id, so the label PDF was never fetched. Fixed: the labelled TikTok package is
  authoritative; true conflicts raise a critical alert. New simulation check: every label reaches its supplier.
- **Settlements lagged at scale** — settlement sync checked only 200 orders per run and cancelled orders
  never left the queue. Fixed: pages through all candidates within a time budget.
- Preview deployments failed (no database for previews; Node 26 instead of 22; npm 12 install-script
  blocking) — fixed (see FINAL_REPORT).
- Sandbox realism: per-line-item TikTok packages modelled; failed label requests change nothing; labels
  only for items in the package.

## Issues found and fixed earlier

- Consolidation ordering used DB wall-clock timestamps → timestamps now come from the injected clock.
- Token expiry status was written inside a transaction that rolled back → status/alert written after the transaction.
- A rate-limited reconcile job could exhaust retries during an outage → rate limiting no longer consumes attempts.
- At-risk (on hold / needs attention) orders inflated profit → reported separately.
- Server-action factory captured non-serializable state (build failure) → factory returns plain functions exported from `use server` modules.
- Shipping page "Sim scan" passed the internal package id to the sandbox (keyed by TikTok package id) → fixed.
- Supplier pick list showed only the variant title → now includes the product name.
- **Recovered labels had no cost** (estimated profit overstated) → quoted price stored on the attempt and used on recovery; regression assertion added.

## Test cases

### `tests/simulation.test.ts` (4)

- ✅ SIMULATED 12-hour LIVE with 240 sales — processes 240 sales from many buyers
- ✅ SIMULATED 12-hour LIVE with 240 sales — injected the required failure scenarios
- ✅ SIMULATED 12-hour LIVE with 240 sales — passes every invariant
- ✅ SIMULATED 12-hour LIVE with 240 sales — consolidates repeat buyers into multi-item packages

### `tests/shipping.test.ts` (15)

- ✅ shipping labels — generates a label after the consolidation window, stores the document privately and dispatches to the supplier
- ✅ shipping labels — prevents duplicate label purchases under concurrency
- ✅ shipping labels — timeout where TikTok actually bought the label → verified and recovered, never bought twice
- ✅ shipping labels — timeout where nothing was bought → confirmed absent, then exactly one retry purchase
- ✅ shipping labels — does not buy a label for an order cancelled during the consolidation window
- ✅ shipping labels — cancellation after label purchase stops the supplier and raises a critical alert
- ✅ package consolidation — combines one buyer's purchases during a LIVE into a single package after the LIVE ends
- ✅ package consolidation — splits when TikTok does not list the packages as combinable
- ✅ package consolidation — finalizes before the dispatch deadline even if the window would be longer
- ✅ tracking and delivery — supplier handoff is not shipment; only a real carrier scan moves stock and status
- ✅ tracking and delivery — confirms delivery from carrier tracking
- ✅ tracking and delivery — flags stalled shipments as delayed, then possibly lost
- ✅ automation modes and emergency pause — emergency pause stops label purchases without losing pending orders; resume completes them
- ✅ automation modes and emergency pause — APPROVAL mode waits for the owner before buying a real label
- ✅ automation modes and emergency pause — refuses AUTOPILOT until every readiness check passes

### `tests/operations.test.ts` (20)

- ✅ supplier fulfillment — retries supplier outages with backoff, then succeeds without duplicate dispatch
- ✅ supplier fulfillment — dead-letters a permanently failing supplier dispatch and alerts
- ✅ supplier fulfillment — supplier payload never contains prices, revenue or buyer identity
- ✅ supplier fulfillment — isolates suppliers: another supplier cannot read or update an assignment
- ✅ supplier fulfillment — supplier out-of-stock report puts the package in exception and alerts
- ✅ supplier fulfillment — escalates when a supplier does not acknowledge in time
- ✅ job system and recovery — retries a failing job with backoff and dead-letters it after max attempts
- ✅ job system and recovery — permanent errors go straight to the dead-letter queue
- ✅ job system and recovery — idempotency keys coalesce duplicate pending jobs
- ✅ job system and recovery — two workers never claim the same job
- ✅ job system and recovery — recovers from a worker crash: stale RUNNING jobs are reclaimed and processed exactly once
- ✅ job system and recovery — recovers missed webhooks via scheduled reconciliation
- ✅ job system and recovery — survives a temporary TikTok outage: order sync retries and completes
- ✅ returns and refunds — mirrors a return request, requires the owner's decision, and restocks after inspection
- ✅ TikTok credentials — an expired refresh token marks the shop TOKEN_EXPIRED and alerts the owner (no network call)
- ✅ TikTok credentials — returns a still-valid access token without refreshing
- ✅ TikTok credentials — capability checker records which sandbox permissions work
- ✅ authentication — logs in, validates the session, and locks out after repeated failures
- ✅ authentication — deactivated users lose access immediately
- ✅ authentication — does not reveal whether an email exists

### `tests/sourcing.test.ts` (9)

- ✅ supplier-independent sourcing — sells only through the ACTIVE source; the standby supplier is linked but sells nothing
- ✅ supplier-independent sourcing — switching to a cheaper supplier is a data change: new orders go to B, the in-flight order stays with A
- ✅ supplier-independent sourcing — a deactivated supplier stops selling at once but keeps its committed units
- ✅ supplier-independent sourcing — refuses to activate one supplier item for two SKUs
- ✅ live routing (real shop): TikTok's warehouse assignment is binding — routes to the supplier at the warehouse TikTok assigned, even when the primary supplier has stock
- ✅ live routing (real shop): TikTok's warehouse assignment is binding — flags for review (never substitutes) when the assigned supplier cannot fulfil
- ✅ live routing (real shop): TikTok's warehouse assignment is binding — refuses live orders without a TikTok warehouse assignment, and sources that are not onboarded
- ✅ orders spanning several suppliers — never combines a TikTok package that also holds another supplier's items (no wasted labels)
- ✅ orders spanning several suppliers — splits one order into one package per supplier, each supplier seeing only its own items

### `tests/stock-sync.test.ts` (12)

- ✅ feed parsing — parses CSV with quotes, BOM, semicolons and summed duplicate rows
- ✅ feed parsing — parses JSON feeds with nested paths
- ✅ feed parsing — only allows public HTTPS feed URLs
- ✅ automatic supplier inventory sync — pulls a CSV feed, matches by supplier SKU, zeroes dropship items missing from the feed, and reports unknown SKUs
- ✅ automatic supplier inventory sync — applies the safety buffer and never sells into it
- ✅ automatic supplier inventory sync — keeps the last good counts when a sync fails, records why, and alerts after repeated failures
- ✅ automatic supplier inventory sync — stops selling when counts are older than the max age, and resumes on the next good sync
- ✅ automatic supplier inventory sync — does not pause units already committed to paid orders
- ✅ automatic supplier inventory sync — reads a Shopify store with the client-credentials grant and paginates variants
- ✅ automatic supplier inventory sync — explains Shopify permission problems instead of failing silently
- ✅ automatic supplier inventory sync — queues each supplier when its interval has elapsed
- ✅ automatic supplier inventory sync — rejects unsafe or incomplete configurations

### `tests/orders.test.ts` (14)

- ✅ order intake — receives an order correctly: verified webhook → authoritative fetch → exact prices → reservation
- ✅ order intake — rejects webhooks with an invalid signature
- ✅ order intake — does not reserve or fulfill unpaid or on-hold orders, then reserves once TikTok reports eligibility
- ✅ order intake — ignores duplicate webhooks (same notification id) and processes the order once
- ✅ order intake — ignores out-of-order (stale) snapshots
- ✅ order intake — releases inventory and cancels the package when an order is cancelled before fulfillment
- ✅ order intake — never oversells: simultaneous orders for the final unit → exactly one wins
- ✅ order intake — database constraints refuse negative inventory even if application code is wrong
- ✅ order intake — flags unmapped SKUs for attention instead of shipping the wrong product
- ✅ order intake — reserves all-or-nothing for multi-item orders
- ✅ multi-supplier routing safeguards — routes separate lines to their actual supplier warehouses in sandbox
- ✅ multi-supplier routing safeguards — does not silently substitute an unmapped explicit warehouse
- ✅ multi-supplier routing safeguards — retries a rolled-back order after restocking without duplicating reservations
- ✅ multi-supplier routing safeguards — stops orders with conflicting TikTok and seller SKU mappings

### `tests/dropship.test.ts` (10)

- ✅ dropship mode — links the SKU to the supplier item, takes the supplier's cost, and sells nothing while stock is unknown
- ✅ dropship mode — never sells more than the supplier reports
- ✅ dropship mode — never takes away units already committed when the supplier count drops, and alerts
- ✅ dropship mode — fulfils from the supplier's warehouse and ships only on a carrier scan
- ✅ dropship mode — keeps supplier stock out of owned inventory: valuation, purchase orders and restock
- ✅ dropship mode — allows one dropship SKU per supplier item, and refuses SKUs that still hold owned stock
- ✅ dropship mode — switching back to owned drops the supplier's quantity
- ✅ dropship mode — suppliers can update only their own stock (portal scoping and signed webhook)
- ✅ dropship mode — warns when a dropship item's stock count is more than a day old
- ✅ blocks stale supplier stock at routing time even before the stale-stock sweep

### `tests/ui-services.test.ts` (7)

- ✅ owner approval decisions — approving wakes the parked job and buys exactly one label
- ✅ owner approval decisions — only the owner can decide; rejection holds the package without buying
- ✅ inbound supplier webhooks — applies signed updates once and rejects bad signatures, replays and foreign assignments
- ✅ inbound supplier webhooks — a supplier hand-off never marks the package shipped
- ✅ label access — scopes label downloads to the assigned, approved supplier and audits every access
- ✅ label access — real (non-simulated) labels are withheld from suppliers not approved for customer data
- ✅ DEMO data generator — creates simulated orders through the real ingest path, and only in DEMO mode

### `tests/concurrency.test.ts` (4)

- ✅ simultaneous purchases and duplicate events — 20 buyers racing for the last 5 units: exactly 5 orders reserve, none oversell
- ✅ simultaneous purchases and duplicate events — the same webhook delivered 10 times at once creates one event and one order
- ✅ simultaneous purchases and duplicate events — the same order snapshot applied concurrently reserves once
- ✅ simultaneous purchases and duplicate events — five overlapping dispatches of one package send it to the supplier exactly once

### `tests/connectors.test.ts` (10)

- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — is never reported as verified/connected: its capabilities are documented but untested
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — authenticates with the API key, stores the token encrypted, and reuses it
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — re-authenticates once on an expired/invalid token, and explains a wrong API key
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — treats CJ rate and daily-points limits as retryable rate limiting
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — counts only US-warehouse stock (China stock cannot serve TikTok US orders)
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — creates the CJ order with platform logistics and an idempotent order number, and never pays
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — refuses to submit without a supplier SKU or required settings
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — cancels only unpaid orders through the API
- ✅ CJdropshipping connector (official API 2.0, mocked HTTP) — verifies CJ webhook signatures: Base64(HMAC-SHA256(openId, raw body))
- ✅ end to end through a supplier connector (APPROVAL mode, mocked CJ) — submits the order to CJ, waits for payment, uploads the TikTok label after payment, then hands off

### `tests/finance-intel.test.ts` (4)

- ✅ minimum profitable price per SKU — flags SKUs whose starting bid no longer covers costs, and re-checks after a supplier price rise
- ✅ minimum profitable price per SKU — compares supplier sources side by side so a cheaper supplier is easy to spot
- ✅ cash position — tracks what is owed to a dropship supplier from hand-off, and payments recorded against it
- ✅ supplier reliability — scores suppliers only from real fulfillment history

### `tests/unit/core.test.ts` (20)

- ✅ money — parses decimal strings exactly without floating point
- ✅ money — applies basis points with half-up rounding
- ✅ money — allocates so parts always sum to the total
- ✅ money — rejects non-integer cents in sums
- ✅ TikTok request signing — builds the signature from sorted params, path, body, wrapped in secret
- ✅ TikTok request signing — excludes the body for multipart requests
- ✅ webhook signature verification — accepts a valid signature
- ✅ webhook signature verification — rejects a tampered body
- ✅ webhook signature verification — rejects missing or wrong signatures
- ✅ encryption — round-trips and detects tampering
- ✅ RBAC — restricts financials and supplier costs to the owner
- ✅ RBAC — fulfillment partners can only use the portal and labels
- ✅ RBAC — managers can pause but only the owner can resume
- ✅ RBAC — denies a missing role
- ✅ auction policy — blocks diamond simulants (CZ, moissanite, rhinestone) regardless of confirmation
- ✅ auction policy — blocks when any variant is a simulant
- ✅ auction policy — requires explicit confirmation for everything else
- ✅ tracking normalization — never treats label creation as a carrier scan
- ✅ retry backoff — grows exponentially and is capped at one hour
- ✅ log redaction — removes tokens, addresses and labels

### `tests/unit/pricing.test.ts` (4)

- ✅ minimum profitable price — handles the tennis-chain example: $0.71 product, $3.50 fulfillment
- ✅ minimum profitable price — uses whichever of profit and margin requires the higher price
- ✅ minimum profitable price — is exact in integer cents across many inputs
- ✅ minimum profitable price — rejects impossible settings

### `tests/routing-policy.test.ts` (14)

- ✅ supplier routing policy — publishes only available authorized US owned stock in live mode
- ✅ supplier routing policy — rejects a non-authorized source 0
- ✅ supplier routing policy — rejects a non-authorized source 1
- ✅ supplier routing policy — rejects a non-authorized source 2
- ✅ supplier routing policy — rejects a non-authorized source 3
- ✅ supplier routing policy — rejects a non-authorized source 4
- ✅ supplier routing policy — rejects a non-authorized source 5
- ✅ supplier routing policy — rejects a non-authorized source 6
- ✅ supplier routing policy — rejects a non-authorized source 7
- ✅ supplier routing policy — sells a domestic supplier's fresh stock live only from an approved, onboarded US source
- ✅ supplier routing policy — never sells through standby or disabled supplier sources
- ✅ supplier routing policy — blocks stale, missing and wrongly linked catalog stock
- ✅ supplier routing policy — does not sell inactive variants or negative available quantity
- ✅ supplier routing policy — only exposes supplier SKU to the supplier that owns it

### `tests/unit/profit.test.ts` (8)

- ✅ profit calculations — matches the $1 bracelet sold for $12 example exactly
- ✅ profit calculations — never counts sales tax as revenue
- ✅ profit calculations — deducts seller discounts but not TikTok-funded platform discounts
- ✅ profit calculations — splits a combined package's costs across orders exactly
- ✅ profit calculations — realized profit uses settlement and does not double-count the TikTok label charge
- ✅ profit calculations — subtracts a seller-paid label from realized profit when TikTok did not deduct it
- ✅ profit calculations — reports no realized profit for unsettled orders and zero revenue for cancelled ones
- ✅ profit calculations — sums totals with integer cents
