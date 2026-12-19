# Supplier / 3PL onboarding

Supplier records for **Everful**, **JB Jewelry** and an additional template exist only as
*profiles* (`npm run db:seed`). They are **not** confirmed partners or active integrations, and the
app never contacts or represents them as such. A supplier becomes usable for real orders only after
the owner records their written authorization and completes the steps below.

## What a supplier can and cannot see

- Can: only assignments for packages routed to their own warehouses — SKU, title, specs, image,
  quantity, ship-by time, packing instructions, and (if approved) the TikTok shipping label.
- Cannot: revenue, prices, margins, costs, payroll, other suppliers, other suppliers' orders, buyer
  contact data beyond what TikTok prints on the label. Attempts to access another supplier's
  assignment return "not found".

## Steps (owner)

1. **Agreement.** Obtain a written agreement covering: fulfillment of BidOnIce-owned inventory,
   fees, processing times, returns/replacements, handling of customer data on labels (use only to
   ship; destroy spare labels), security contact, and permission to name them as a partner.
2. **Profile** (Suppliers → supplier): contact, fees per package (fulfillment, shipping handling,
   packaging), minimum order quantity, processing time, return and replacement policies.
3. **Warehouses:** add each US warehouse address. After confirming the address is registered as a
   warehouse in TikTok Seller Center, select the matching TikTok warehouse and tick *approved*.
   Labels are never purchased for an unapproved or unmapped warehouse.
4. **Inventory:** record stock BidOnIce actually owns at that warehouse (Inventory → purchase order
   → approve → receive). The supplier's catalog stock is reference only and is never sold.
5. **Integration method** (Integration card):
   - **B. Portal** (recommended to start): create portal logins (bottom of the supplier page). The
     supplier signs in at `/login`, sees assignments, downloads labels, confirms acknowledge → packing
     → packed → handed to carrier, reports problems, and uploads packing photos.
   - **C. Webhook:** enter the supplier's HTTPS URL and generate a signing secret (shown once).
     Outbound: `POST` `{ "event": "fulfillment.requested", "data": <payload> }` with headers
     `X-BidOnIce-Timestamp`, `X-BidOnIce-Signature` = hex HMAC-SHA256(secret, timestamp + "." + body),
     `Idempotency-Key` = assignment id. Cancellations send `fulfillment.cancelled`.
     Inbound status updates: `POST /api/suppliers/<slug>/webhook` with the same signature headers
     (timestamp within 5 minutes) and body
     `{ "eventId": "unique", "assignmentId": "...", "action": "ACKNOWLEDGE|START_PACKING|PACKED|HANDED_OFF|REJECT|ISSUE", "note": "...", "issue": { "type": "OUT_OF_STOCK|DAMAGED|WRONG_ITEM|LABEL_PROBLEM|OTHER", "sku": "...", "description": "..." } }`.
     Label links in payloads are signed and expire after 72 hours.
   - **A. API:** generic REST adapter (`POST <baseUrl>/fulfillment-requests`, auth header stored
     encrypted). Map it to the supplier's documented API once they grant access; do not guess
     undocumented endpoints.
   - **D. File export:** the supplier page (and portal) offers a CSV of open assignments: SKUs,
     quantities, ship-by, tracking and 24-hour label links. No prices or buyer data.
   - **E. Manual:** a manager is alerted to forward each assignment.
6. **Authorization & data approval:** tick *Supplier has authorized this arrangement*, record the
   evidence (agreement date, signatory), and tick *Approved to receive customer shipping labels* only
   once data-handling terms are signed. Then set status **SANDBOX** for testing.
7. **Test in DEMO/SANDBOX:** generate simulated orders (Settings → Demo data) routed to the
   supplier's warehouse and have the supplier walk through the portal or webhook flow. Simulated labels
   are watermarked and must not be used.
8. **Activate:** set status **ACTIVE**. (The app refuses ACTIVE without confirmed authorization.)
9. **Quality:** record inspections on the supplier page; review rejection/issue rates monthly.

## Supplier-stock mode (sandbox and planning only)

For US-local live TikTok orders, use owned inventory at the supplier's authorized US warehouse. Third-party fulfillment still ships directly to the buyer; the retailer retains ownership and the supplier is the fulfillment provider. Supplier catalog stock may be monitored and tested in the sandbox, but is not published as live stock or routed to real labels or dispatch. Do not interpret supplier factory counts as owned inventory. Verify current TikTok policy and approved product category before operating.

Each seller SKU maps to the exact product variant. Configure separate supplier profiles for each company, and each physical warehouse with its matching TikTok warehouse ID. Use explicit SKU mappings for suppliers; do not substitute styles or fulfill from a warehouse different from the order assignment. Owned inventory can be held at several approved locations, but TikTok's assigned ship-from location is binding. If a confirmed location cannot fulfill, stop for review rather than reroute an order or label to another location automatically.

The following steps describe the sandbox supplier-stock workflow.

1. **Agreement first.** In writing: the supplier allows you to resell these items, ships within TikTok's
   handling time (dispatch within 2 business days; delivered within about 6), uses plain packaging with
   no supplier branding or invoices, keeps stock counts current, and permits use of their product photos.
   The supplier must ship from a **US warehouse** registered as your warehouse in TikTok Seller Center.
2. **Catalog:** on the supplier's page add each item (supplier SKU, name, wholesale price, current stock).
3. **Product & SKU:** create the product and SKU on Products (your price and minimum price), then
   **Owned or dropship → Make dropship**, choosing the supplier item and warehouse. The SKU takes the
   supplier's wholesale price as its cost. One SKU per supplier item.
4. **Stock:** BidOnIce only sells up to the supplier's reported count; unknown counts sell nothing.
   Counts can be updated on the supplier page, by the supplier in the portal (**Stock**), or by their
   system with a signed `STOCK_UPDATE` webhook:
   `{ "eventId": "unique", "action": "STOCK_UPDATE", "stock": [{ "supplierSku": "EV-123", "quantity": 12 }] }`
   (unknown SKUs are returned as `unknownSkus`). You are alerted if a count drops below orders already
   committed, and when a dropship item's count is more than 24 hours old.
5. **Automatic inventory sync (recommended).** On the supplier page, **Automatic inventory sync**
   pulls the supplier's stock every 5–1440 minutes (default 15) from whichever they already have:
   - **CSV feed URL** (also a Google Sheet: *File → Share → Publish to web → CSV*): name the SKU and
     quantity columns. Rows for the same SKU are added together. Use a feed limited to the linked warehouse if evaluating its local stock.
   - **JSON feed URL**: name the SKU and quantity fields (dotted paths allowed) and, if needed, the
     path to the list of items. Optional auth header (stored encrypted).
   - **Shopify store**: the supplier creates an app in Shopify's Dev Dashboard with **read_products**
     and **read_inventory**, and gives you its client ID and secret (or a legacy `shpat_` token).
     BidOnIce reads each variant's SKU and total sellable quantity (API version 2026-10).

   A full feed is authoritative: dropship items it no longer lists are set to 0. If a sync fails, the
   last counts stay in use and you are alerted after 3 failures in a row.
   **Safety buffer** (per supplier) holds back N units of every item, covering stock the supplier sells
   elsewhere between syncs. **Max stock age** (Settings, default 24h) stops a SKU selling when its
   count is older than that, with a warning at half the age; it resumes on the next good count.
   Units already sold to paid orders are never taken away. The supplier's portal shows how many units
   are **held for BidOnIce orders**, so they set them aside until shipped.

   Message to send a supplier:
   > To sell your items without overselling, we sync your stock automatically. Could you share one of:
   > (1) a CSV or JSON inventory feed URL with your SKU and available quantity, updated at least hourly;
   > (2) a Google Sheet with SKU and quantity, published as CSV; or (3) if you use Shopify, a Dev
   > Dashboard app with read_products and read_inventory access, and its client ID and secret?
   > We only read stock levels.
6. Supplier stock never counts as owned inventory: it is excluded from inventory value, purchase orders
   and restock suggestions. Switching a SKU back to **owned** drops the supplier's quantity.

Auction note: the application conservatively blocks diamond simulants, including CZ, from auction listings. Confirm the exact product and category eligibility with TikTok before auctioning; use eligible fixed-price LIVE listings as an alternative.

## Operating rules communicated to the supplier

- Pack exactly the listed SKUs/quantities into one package; attach only the provided label.
- Confirm hand-off when the carrier collects; BidOnIce marks shipped only after the carrier scan.
- If an assignment shows CANCELLED, do not ship.
- Report shortages or damage immediately instead of substituting items.
