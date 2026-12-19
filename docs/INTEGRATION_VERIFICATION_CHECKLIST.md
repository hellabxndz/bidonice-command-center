# Real integration verification checklist

Work through this in order with real accounts. Record date, operator and result for each step.
Steps marked 💲 can spend money — do them only in **APPROVAL** mode with explicit owner approval.
Nothing in this checklist has been performed yet: all automated results so far are from the sandbox.

## A. Platform
- [ ] `/api/health` OK on the production domain; HTTPS only; security headers present.
- [ ] Owner login works; lockout after repeated failures; manager/host/partner logins see only their sections.
- [ ] Cron tick runs every minute (Settings → Background jobs counts change; no DEAD jobs).
- [ ] Backup taken and restore verified into a disposable database.
- [ ] Test alert email received (if configured).

## B. TikTok connection (read-only)
- [ ] Every endpoint in `endpoints.ts` verified against Partner Center and marked `verified: true`.
- [ ] OAuth connect succeeds; shop name, region and scopes shown; no token visible anywhere in the UI.
- [ ] Capability check: authorization, orders.read, products.read, logistics.warehouses, fulfillment.combine, aftersales.read, finance.read = APPROVED.
- [ ] Product sync imports TikTok SKUs; every live SKU mapped to a variant.
- [ ] Warehouse sync lists TikTok warehouses; each supplier warehouse mapped and approved.
- [ ] Token refresh observed (Settings shows new expiry) without errors.

## C. Webhooks & orders (read-only)
- [ ] A real order webhook arrives (audit log shows no `webhook.signature_invalid`).
- [ ] Order appears with correct items, prices, discounts, tax (excluded from revenue), ship-by time.
- [ ] Unpaid order stays AWAITING PAYMENT; no inventory reserved.
- [ ] Buyer cancellation before shipping releases the reservation.
- [ ] Reconciliation: temporarily block webhooks (or wait) and confirm the 15-minute reconcile imports missed orders.

## D. Consolidation
- [ ] Two orders from the same buyer during a LIVE share one OPEN package.
- [ ] After LIVE ends + finalize window, TikTok combinable packages are refreshed and combined (or split if TikTok refuses).

## E. Labels 💲 (APPROVAL mode)
- [ ] Approval request shows the quoted label price; approve one.
- [ ] Exactly one label purchased; tracking number recorded; PDF stored privately and downloadable only by owner/manager and the assigned approved supplier.
- [ ] Re-running the job / clicking verify does not buy a second label.
- [ ] Order shows IN FULFILLMENT, not shipped.

## F. Supplier
- [ ] Assignment visible in the supplier portal (or webhook received / CSV exported) without prices or buyer data.
- [ ] Supplier cannot open another supplier's assignment or label (expect "not found").
- [ ] Acknowledge → packed → handed off recorded; package AWAITING COLLECTION.
- [ ] First carrier scan moves package and order to IN TRANSIT; inventory reservation consumed.
- [ ] Delivery scan → DELIVERED.

## F2. Supplier connector (e.g. CJdropshipping) 💲
- [ ] Connector settings saved; **Test connection** succeeds (API key accepted).
- [ ] Inventory sync via the connector shows US-warehouse stock that matches the supplier's dashboard.
- [ ] Cost sync matches the supplier's current price for 3 SKUs.
- [ ] One order in APPROVAL mode: supplier order created (not paid), payment alert received, you pay
      it in the supplier's account, label uploaded once, status reaches handed off, carrier scan → IN TRANSIT.
- [ ] Cancellation of an unpaid test order succeeds; a paid order is refused with a clear message.
- [ ] Supplier webhook (if configured) arrives with a valid signature.

## F3. Multi-supplier sourcing
- [ ] A SKU with two sources: switching sources moves new orders only; an in-flight order stays with
      the original supplier; each supplier receives its own SKU code.
- [ ] An order assigned by TikTok to supplier B's warehouse routes to supplier B even when A has stock.
- [ ] Out of stock at the assigned source → order flagged for review, nothing substituted.

## G. Exceptions
- [ ] Emergency pause stops new label purchases and dispatch; resume continues them; no orders lost.
- [ ] Supplier "out of stock" report puts the package in EXCEPTION with a critical alert.
- [ ] Cancellation after label purchase holds the package in EXCEPTION (void the label in Seller Center).
- [ ] Return request appears for owner decision; nothing is refunded automatically.

## H. Money
- [ ] After settlement, Finances shows realized profit for the order matching the TikTok statement.
- [ ] Estimated vs realized difference explained (fees, label charge).
- [ ] Daily report email/notification content correct.

## I. Sign-off
- [ ] All above passed on real orders; owner records E2E confirmation in Settings.
- [ ] Limits set; only then consider AUTOPILOT.
