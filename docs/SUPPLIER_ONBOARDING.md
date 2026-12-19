# Supplier / 3PL onboarding

BidOnIce is **supplier-independent**: every supplier (CJdropshipping, NUOYA, a domestic wholesaler or
any future partner) is a record you configure in the app, and every SKU can be sourced from several
suppliers. Switching a SKU to a cheaper supplier is a setting change, never a code change.

Supplier records for **Everful**, **JB Jewelry** and a template exist only as *profiles*
(`npm run db:seed`). No supplier is a confirmed partner or a connected integration until the owner
records its written authorization and a supervised test order has succeeded.

## TikTok Shop US rules that shape supplier choice (Seller University, checked Dec 2026)

- Cross-border orders are **not permitted** on the US platform, and TikTok Shipping covers **US
  domestic warehouses only**. Stock held outside the US (for example in a
  supplier's China warehouse) cannot fulfil TikTok US orders; a supplier's **US warehouse** can.
- Sellers may ship from their **own or third-party warehouses**. Each warehouse must be **listed in
  Seller Center**, and each order must ship from the warehouse **TikTok assigns** to it (a mismatch
  fee is planned for early 2027).
- Standard delivery: first delivery attempt within **6 business days**; 95% on time.
- LIVE auctions: moissanite and other diamond simulants (incl. CZ) are not allowed; new fashion
  jewelry is not an eligible auction category. Sell those at fixed price in LIVE.

The app enforces this: a real order is only routed to an **active, approved, US, Seller-Center-mapped
warehouse of an onboarded supplier**, and only to the warehouse TikTok assigned.

## What a supplier can and cannot see

- Can: only assignments for packages routed to their own warehouses — SKU (and their own SKU code),
  title, specs, image, quantity, ship-by time, packing instructions, the TikTok shipping label (if
  approved for customer data), and in the portal, their own stock counts and units held for BidOnIce.
- Cannot: revenue, prices, margins, payroll, other suppliers or their orders, other suppliers' SKU
  codes. Another supplier's assignment or item returns "not found".

## Onboarding steps (owner)

1. **Agreement.** In writing: permission to resell/fulfil, fees, processing times (TikTok handling
   time: dispatch within ~2 business days), plain packaging without supplier branding or invoices,
   returns/replacements, handling of customer data on labels (ship only; destroy spare labels), stock
   updates, permission to use product photos, security contact.
2. **Profile** (Suppliers → supplier): contact, country, fees per package (fulfillment, shipping
   handling, packaging), minimum order quantity, processing time, return and replacement policies.
3. **Warehouses:** add each warehouse with its country. After confirming it is listed in TikTok Seller
   Center, select the matching TikTok warehouse and tick *approved*. Non-US or unapproved warehouses
   never receive real orders.
4. **Catalog:** add the supplier's items (their SKU, name, wholesale price, stock).
5. **Connector** (Connector & capabilities card): choose how BidOnIce talks to the supplier.
   - **Standard** (any supplier, no code): orders through the **portal**, a signed **webhook**, the
     supplier's **REST API**, a **bulk CSV export** or **manual** hand-off; stock from a CSV/JSON feed,
     Google Sheet, Shopify, webhook, portal or manual updates.
   - **CJdropshipping**: see `CJDROPSHIPPING_SETUP.md`.
   The capability table shows each function as *Supported*, *Documented, not yet verified*, *Manual /
   portal* or *Not available*. Nothing documented-but-untested is ever shown as connected.
6. **Inventory sync** (Automatic inventory sync card): CSV feed URL / Google Sheet (published as CSV),
   JSON feed (REST API) with optional auth header, Shopify (Dev Dashboard app with read_products +
   read_inventory; client ID and secret), or the supplier's connector (e.g. CJ). Interval 5–1440 min.
   A full feed is authoritative (missing items → 0). Set a **safety buffer** (units held back per item)
   for stock the supplier sells elsewhere between syncs. **Max stock age** (Settings, default 24h) stops
   a SKU selling when its count is too old; it resumes on the next good count.
7. **Authorization & data approval:** tick *Supplier has authorized this arrangement* with evidence, and
   *Approved to receive customer shipping labels* only once data-handling terms are signed. Status
   **SANDBOX** for testing, **ACTIVE** after a supervised real order.
8. **Portal logins** for supplier staff (bottom of the supplier page).

## Sourcing a SKU from one or more suppliers

On **Products → (product) → Supplier sources**, each SKU lists every supplier that can supply it:
their SKU, ships-from warehouse, status, unit cost, per-order fees, **minimum profitable price**,
profit at your list price, stock and freshness, live eligibility and reliability score.

- **Add supplier source**: pick a supplier item + warehouse, as *Standby* (compare only) or *Active*.
- **Switch to this supplier**: makes that source the only active one; others go to standby. Orders
  already placed keep the supplier they were routed to — nothing in flight is moved.
- **Also sell from here**: several active sources at once (each publishes its own stock to its own
  TikTok warehouse; TikTok assigns each order to a warehouse, and that assignment is binding).
- **Disable**: stop a source immediately; units already sold to paid orders still ship.
- A supplier item can be the active source of only one SKU (prevents selling the same stock twice).
- If the assigned source cannot fulfil an order, the order is **flagged for review** — the app never
  silently substitutes another supplier, warehouse or product.

Owned stock (bought and received into a warehouse) and supplier-reported stock are always kept
separate: supplier stock is excluded from inventory value, purchase orders and restock suggestions.

## Orders with items from several suppliers

BidOnIce splits such orders into one package per supplier/warehouse, each with its own label and
supplier assignment, and never combines a TikTok package that also holds another supplier's items.
**Live caveat:** a TikTok order carries one assigned warehouse; until TikTok's per-package warehouse
data is verified for your account, live orders that mix items from different suppliers' warehouses are
flagged for review instead of being split automatically (see `PRODUCTION_BLOCKERS.md`).

## Supplier payments and reliability

- **Payments** (supplier page): what you owe (dropship goods + per-package fees once handed over, plus
  approved purchase orders, minus payments recorded) and what is coming due for unshipped orders.
  BidOnIce never pays a supplier automatically.
- **Reliability** (last 90 days, real orders only): acknowledgement on time, shipped before the ship-by
  deadline, rejections, issues, problem packages, sync health, and a 0–100 score after 5+ orders.

## Message to send a supplier for stock sync

> To sell your items without overselling, we sync your stock automatically. Could you share one of:
> (1) a CSV or JSON inventory feed URL with your SKU and available quantity at your US warehouse,
> updated at least hourly; (2) a Google Sheet with SKU and quantity, published as CSV; or (3) if you use
> Shopify, a Dev Dashboard app with read_products and read_inventory access, and its client ID and
> secret? We only read stock levels.

## Operating rules communicated to the supplier

- Pack exactly the listed SKUs/quantities into one package; attach only the provided label.
- Confirm hand-off when the carrier collects; BidOnIce marks shipped only after the carrier scan.
- If an assignment shows CANCELLED, do not ship. Report shortages or damage instead of substituting.
- Keep stock counts current; set aside units shown as held for BidOnIce orders.
