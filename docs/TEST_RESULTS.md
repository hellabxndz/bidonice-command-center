# Test results

Run date: 2026-12-18 · Environment: local PostgreSQL 16, Node 22 · Command: `npm test`

> All integration tests run against the **sandbox** TikTok gateway and simulated suppliers on a disposable
> database. They prove the system's logic and safety rules. **They are not live production tests**: no real
> TikTok API, label, carrier or supplier was contacted. Real-integration verification is in
> `INTEGRATION_VERIFICATION_CHECKLIST.md`.

**Result: 105 tests, 105 passed, 0 failed, across 9 files.**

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
| `npm run simulate` | all 12 invariants PASS — see `SIMULATION_REPORT.md` |

## Issues found and fixed during testing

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

### `tests/ui-services.test.ts` (7)

- ✅ owner approval decisions — approving wakes the parked job and buys exactly one label
- ✅ owner approval decisions — only the owner can decide; rejection holds the package without buying
- ✅ inbound supplier webhooks — applies signed updates once and rejects bad signatures, replays and foreign assignments
- ✅ inbound supplier webhooks — a supplier hand-off never marks the package shipped
- ✅ label access — scopes label downloads to the assigned, approved supplier and audits every access
- ✅ label access — real (non-simulated) labels are withheld from suppliers not approved for customer data
- ✅ DEMO data generator — creates simulated orders through the real ingest path, and only in DEMO mode

### `tests/dropship.test.ts` (9)

- ✅ dropship mode — links the SKU to the supplier item, takes the supplier's cost, and sells nothing while stock is unknown
- ✅ dropship mode — never sells more than the supplier reports
- ✅ dropship mode — never takes away units already committed when the supplier count drops, and alerts
- ✅ dropship mode — fulfils from the supplier's warehouse and ships only on a carrier scan
- ✅ dropship mode — keeps supplier stock out of owned inventory: valuation, purchase orders and restock
- ✅ dropship mode — allows one dropship SKU per supplier item, and refuses SKUs that still hold owned stock
- ✅ dropship mode — switching back to owned drops the supplier's quantity
- ✅ dropship mode — suppliers can update only their own stock (portal scoping and signed webhook)
- ✅ dropship mode — warns when a dropship item's stock count is more than a day old

### `tests/orders.test.ts` (10)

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

### `tests/unit/profit.test.ts` (8)

- ✅ profit calculations — matches the $1 bracelet sold for $12 example exactly
- ✅ profit calculations — never counts sales tax as revenue
- ✅ profit calculations — deducts seller discounts but not TikTok-funded platform discounts
- ✅ profit calculations — splits a combined package's costs across orders exactly
- ✅ profit calculations — realized profit uses settlement and does not double-count the TikTok label charge
- ✅ profit calculations — subtracts a seller-paid label from realized profit when TikTok did not deduct it
- ✅ profit calculations — reports no realized profit for unsettled orders and zero revenue for cancelled ones
- ✅ profit calculations — sums totals with integer cents
