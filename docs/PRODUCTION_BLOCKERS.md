# Remaining production blockers

The system is built and tested against a **sandbox**. These items require the owner, TikTok or
suppliers, and must be completed before real orders are processed. None of them can be completed by
code alone.

## Must complete before APPROVAL mode

1. **TikTok API verification** — all 20 endpoint definitions, the token endpoints, error codes and the
   webhook signature scheme are unverified (Partner Center docs could not be read). Verify each and set
   `verified: true` in `src/server/tiktok/endpoints.ts` (`TIKTOK_API_SETUP.md` §5). Field names in
   `live-client.ts` response mapping must be checked at the same time.
2. **TikTok app approval & scopes** — app created, scopes granted, webhooks subscribed; capability
   check shows required capabilities APPROVED.
3. **TikTok Shipping eligibility** — confirm the shop uses TikTok Shipping for these orders and that
   label purchase (createPackages) and document download work for your account.
4. **Supplier agreements** — no supplier (Everful, JB Jewelry or others) is a confirmed partner.
   At least one must sign, be configured and tested (`SUPPLIER_ONBOARDING.md`).
5. **Warehouse registration** — each supplier warehouse registered in Seller Center and mapped.
6. **Owned inventory recorded** — real stock received into the system per warehouse; TikTok SKUs
   mapped to variants (unmapped SKUs put orders in NEEDS ATTENTION).
7. **Production infrastructure** — Neon, private S3 bucket, secrets, Vercel Pro (per-minute cron),
   email alerts (`DEPLOYMENT.md`).
8. **One supervised real end-to-end order** in APPROVAL mode (`INTEGRATION_VERIFICATION_CHECKLIST.md`).

## Must complete before AUTOPILOT mode (enforced by the app)

9. Spending limits set (per-label max, daily label spend, packages per hour).
10. Owner E2E confirmation recorded in Settings after the checklist passes.
11. A period of APPROVAL-mode operation with reconciliation reviewed daily (recommended ≥ 2 weeks).

## Suppliers and multi-supplier fulfillment

- **No supplier connector is verified.** CJdropshipping is implemented from CJ's official API docs but
  untested with a real account; a few request bodies (label upload, cancel) came from summarised doc
  pages (`CJDROPSHIPPING_SETUP.md`). Run one supervised CJ order before relying on it.
- Each dropship supplier needs a **US warehouse listed in your Seller Center**; China-warehouse stock
  cannot fulfil TikTok US orders (cross-border orders are not permitted on the US platform).
- **Live orders mixing items from different suppliers' warehouses** are flagged for review rather than
  split automatically: a TikTok order carries one assigned warehouse, and how TikTok reports per-package
  warehouses for split orders must be verified with the real API first. Single-supplier orders and
  sandbox multi-supplier orders route and split automatically.
- Confirm current TikTok US fulfillment rules for supplier-shipped (dropship) orders with your account
  manager; the official pages checked (Dec 2026) allow third-party warehouses listed in Seller Center and
  require shipping from the warehouse TikTok assigns.

## Auctions

12. Confirm LIVE auction eligibility for the account in Seller Center, then confirm each product's
    category eligibility individually. CZ, moissanite, rhinestone, crystal and other simulants are
    blocked (TikTok Seller University, knowledge_id 6110392477746958, updated 2026-12-10). The temporary
    auction listing API is allowlist-only and is not used.

## Known limitations

- Viewer counts, bidding activity and product impressions have no authorized data source here; they are
  displayed as unavailable.
- Refunds, returns and replacements are decided in the app but executed in TikTok Seller Center's
  after-sales flow (no automated refund calls).
- Label cost of a label recovered after a timeout uses the quoted price until settlement data arrives.
- TikTok's API does not expose an available-to-withdraw balance here; Finances shows pending payouts
  and recent payouts instead.
- Supplier payables are estimates (goods + per-package fees from hand-off, approved POs) until you
  record payments; check them against supplier invoices.
- Package splitting after a supplier reports a partial shortage is handled by exception + manual action.
- Simulation timing includes random retry jitter, so exact figures vary between runs; the invariants
  must pass on every run.
- Sales-tax handling assumes TikTok collects and remits marketplace tax (tax is excluded from revenue);
  confirm with your accountant.
