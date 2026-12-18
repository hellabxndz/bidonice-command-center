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

## Dropship mode (selling the supplier's stock)

Use this when you sell items the supplier stocks and ships, instead of stock you bought.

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
5. Supplier stock never counts as owned inventory: it is excluded from inventory value, purchase orders
   and restock suggestions. Switching a SKU back to **owned** drops the supplier's quantity.

Auction note: TikTok does not allow moissanite or other diamond simulants (which includes CZ) in LIVE
auctions, and new fashion jewelry is not an eligible auction category. Sell such items at fixed price in LIVE.

## Operating rules communicated to the supplier

- Pack exactly the listed SKUs/quantities into one package; attach only the provided label.
- Confirm hand-off when the carrier collects; BidOnIce marks shipped only after the carrier scan.
- If an assignment shows CANCELLED, do not ship.
- Report shortages or damage immediately instead of substituting items.
