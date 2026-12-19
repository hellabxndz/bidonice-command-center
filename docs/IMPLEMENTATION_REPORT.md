# Implementation report

## Summary

A Next.js 16 (App Router) + TypeScript + Tailwind v4 application on PostgreSQL (Neon) via Prisma 7,
designed for Vercel. All business logic runs server-side; the browser receives rendered HTML and one
small client component (a confirm button). External side effects — TikTok writes, paid labels,
supplier dispatch, purchase orders, refunds — pass through a single automation guard that enforces
the DEMO / APPROVAL / AUTOPILOT mode, the emergency pause, owner approvals and spending limits.

The existing repository check found no prior code; the project was created from scratch.

## Architecture

```
Browser ──► Next.js pages (server components) ──► server actions (formAction: authz → zod → handler → audit)
TikTok  ──► /api/webhooks/tiktok (HMAC verify → dedupe → persist → enqueue)        ┐
Supplier──► /api/suppliers/:slug/webhook (HMAC + timestamp → dedupe → apply)       ├─► Postgres
Vercel Cron (1/min) ──► /api/cron/tick ──► scheduleTick + runJobs (durable queue)  ┘
Jobs ──► TikTokGateway (LiveTikTokClient | Sandbox) / SupplierAdapter / Storage (S3 | DB, AES-256-GCM)
```

### Source map

| Area | Location |
|---|---|
| Schema, CHECK constraints, migrations | `prisma/schema.prisma`, `prisma/migrations/` |
| Auth (argon2id, DB sessions, lockout, rate limit), RBAC | `src/lib/auth/*`, `src/lib/rate-limit.ts` |
| Money (integer cents), crypto, redaction, audit | `src/lib/money.ts`, `src/lib/crypto.ts`, `src/lib/redact.ts`, `src/lib/audit.ts` |
| Automation modes, guard, approvals, readiness, pause | `src/server/automation/*` |
| Durable job queue, handlers, periodic schedule | `src/server/jobs/*` |
| TikTok client, signing, tokens, webhooks, capabilities, sync, sandbox | `src/server/tiktok/*`, `src/server/webhooks/tiktok.ts` |
| Order ingest & state | `src/server/orders/*` |
| Inventory reservations, POs, restock | `src/server/inventory/*` |
| Consolidation, labels, tracking, label access | `src/server/fulfillment/*` |
| Supplier adapters, dispatch, portal actions, inbound webhooks | `src/server/suppliers/*` |
| Profit engine & reports, settlements | `src/server/finance/*` |
| Returns / refunds / cancellations | `src/server/aftersales/*` |
| LIVE sessions & metrics | `src/server/live/*` |
| Retention / deletion | `src/server/maintenance/*` |
| DEMO data, simulation | `src/server/demo/*`, `src/server/simulation/*` |
| Pages | `src/app/(app)/*` (staff), `src/app/portal/*` (suppliers), `src/app/api/*` |

## Key safety properties and where they are enforced

| Requirement | Mechanism |
|---|---|
| Never fulfill unpaid / cancelled / held orders; bids are not orders | Orders enter only from TikTok order data; `isFulfillmentEligible` requires a paid, not-on-hold status (`orders/status.ts`); re-checked immediately before label purchase (`labels.ts`) |
| Out-of-order / duplicate webhooks | Webhook dedupe (unique source+id), every event triggers a fresh authoritative fetch, stale snapshots rejected by `update_time` under an advisory lock (`orders/ingest.ts`) |
| No overselling | Conditional `UPDATE … WHERE onHand - reserved >= qty` + DB CHECK constraints; all-or-nothing per order; failures → NEEDS_ATTENTION + critical alert |
| Dropship mode | A SKU marked DROPSHIP is linked to one supplier catalog item and warehouse; the supplier's reported count is mirrored into a supplier-stock balance (`onHand = max(reported, reserved)`) so the same conditional reservation prevents overselling; never counted as owned (valuation, POs, restock); alerts for counts below committed orders and for counts older than 24h (`inventory/dropship.ts`) |
| Supplier inventory sync | Scheduled pull from a supplier CSV/JSON feed or Shopify (client-credentials app) matched by supplier SKU; full feed authoritative (missing → 0); per-supplier safety buffer; SKUs stop selling past the max stock age; HTTPS-only public feed hosts, 10 MB / 20 s limits, credentials encrypted (`suppliers/stock-feed.ts`) |
| Supplier independence | `SupplierOffer`: several supplier sources per SKU; ACTIVE sells, STANDBY compares; switching is a status change; in-flight orders keep their source; line cost from the routed source (`inventory/dropship.ts`) |
| Supplier connectors | Standard interface with capability flags; generic (portal/webhook/REST/file/manual) and CJdropshipping from official docs, marked untested (`suppliers/connectors/*`, `suppliers/connector-sync.ts`) |
| No duplicate supplier orders | Atomic claim on the assignment before sending; CJ order number / webhook Idempotency-Key as second layer (`suppliers/dispatch.ts`) |
| Multi-supplier consolidation | Never combine a TikTok package that also holds another supplier's items; labelled TikTok package is authoritative (`fulfillment/consolidation.ts`, `fulfillment/labels.ts`) |
| Pricing & cash | Minimum profitable price (exact cents), per-SKU/per-source checks, supplier payables, working capital (`finance/pricing.ts`, `profitability.ts`, `cash.ts`) |
| Supplier catalog ≠ owned stock | `SupplierCatalogItem.supplierReportedStock` is display-only; reservations use `InventoryBalance` only |
| No duplicate labels | Atomic NONE/FAILED→IN_FLIGHT claim; unique `successMarker`; unique tracking number; timeouts → NEEDS_VERIFICATION → TikTok is queried before any retry |
| No fake labels / tracking | Sandbox output is watermarked "SIMULATED - NOT A VALID SHIPPING LABEL", tracking prefixed `SIM-`, rows flagged `isSimulated` |
| Shipped only on carrier scan | Package/order move to IN_TRANSIT only from tracking events; supplier "handed off" → AWAITING_COLLECTION |
| Consolidation, ship after LIVE | Lines grouped by buyer+address+warehouse into OPEN packages; finalized N minutes after LIVE ends or earlier if the ship-by deadline requires; TikTok combinable packages refreshed before shipping |
| Approved US ship-from only | Real purchases require `isApprovedShipFrom` + mapped TikTok warehouse; order-required warehouse must match |
| Emergency pause | Parks label purchase, dispatch and combine jobs without consuming retries; inbound processing continues; resume re-wakes parked jobs |
| AUTOPILOT gated | Readiness: real shop connected, required capabilities approved, onboarded supplier, limits set, owner E2E confirmation |
| No automatic refunds / replacements / spend | REFUND/REPLACEMENT always owner; POs need owner approval or the explicit restock budget |
| Supplier isolation | Every supplier query filtered by `user.supplierId`; foreign ids indistinguishable from missing; payloads exclude prices and buyer data; labels only to customer-data-approved suppliers |
| Sales tax not revenue; integer cents | Profit engine excludes tax; all amounts are integer cents with exact allocation |
| LIVE metrics only from authorized data | Viewer count / bidding activity shown as "Unavailable" |
| Auctions | Disabled by default; account + per-product confirmation; CZ / moissanite / rhinestone / crystal / simulants blocked per TikTok Seller University policy |

## Bug found and fixed during this phase

While completing the UI phase, the full simulation exposed that a label **recovered after an
ambiguous timeout** was recorded with no cost, overstating estimated profit (by ~$5 on 240 sales)
until settlement arrived. It surfaced only in runs where the injected "timeout but TikTok actually
bought it" fault occurred. Fix: the quoted price is stored on the purchase attempt before calling
TikTok and is used when the label is recovered (`fulfillment/labels.ts`); a regression assertion was
added to the recovery test.

## Phase log

| Phase | Content | Verification |
|---|---|---|
| 1 Foundation | Project, schema, migrations, CHECK constraints, env, crypto, money | `prisma validate`, migrations applied, constraint inspection |
| 2 Auth & RBAC | argon2id, sessions, lockout, rate limits, permissions, audit | unit tests |
| 3 TikTok integration | Endpoint registry, signing, OAuth tokens, webhooks, capability checker, sandbox | unit + integration tests |
| 4 Orders & inventory | Ingest, eligibility, reservations, POs, restock | `orders.test.ts` |
| 5 Fulfillment | Consolidation, labels, documents, tracking, supplier dispatch | `shipping.test.ts` |
| 6 Operations | Returns, settlements, profit, notifications, retention, token expiry | `operations.test.ts`, `profit.test.ts` |
| 7 Automation & safety | Modes, guard, approvals, pause, readiness | shipping/operations tests |
| 8 Simulation | 240-sale 12-hour LIVE with injected faults, 12 invariants | `simulation.test.ts`, `npm run simulate` |
| 9 UI & portal | All 10 sections + supplier portal + API routes | `next build`, Playwright smoke tests, `ui-services.test.ts` |
| 10 Deployment & docs | vercel.json, env template, backup/restore, docs | backup→restore verified locally |
| 11 Supplier independence (Dec 19) | deploy fixes, PR #1, supplier sources, connectors + CJ, pricing, cash, dashboard | 155 tests; 200/1,000-sale multi-supplier simulations 13/13 — see `FINAL_REPORT.md` |
