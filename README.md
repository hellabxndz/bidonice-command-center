# BidOnIce Command Center

Operations platform for BidOnIce's TikTok Shop LIVE jewelry business: order intake from TikTok,
inventory reservations, buyer consolidation, TikTok Shipping labels, supplier/3PL fulfillment,
carrier tracking, returns, and real-vs-estimated profit — with a supplier portal and role-based access.

**Supplier-independent:** any number of suppliers (CJdropshipping, NUOYA, domestic wholesalers, future
partners) are configured in the app — no code per supplier. A SKU can be sourced from owned stock or from
one or more suppliers' stock; switching a SKU to a cheaper supplier is a setting, with a side-by-side
price comparison. Real orders ship only from approved, Seller-Center-listed **US** warehouses (TikTok US
does not allow cross-border orders) — see `docs/SUPPLIER_ONBOARDING.md`.

**Default mode is DEMO.** Nothing real is bought, shipped or written to TikTok until the owner
connects real accounts, verifies the integration, and switches modes. See `docs/PRODUCTION_BLOCKERS.md`.

## Quick start (local)

```bash
cp .env.example .env            # fill DATABASE_URL, DIRECT_URL, ENCRYPTION_KEY, HASH_SECRET, CRON_SECRET
npm install
npx prisma migrate deploy
npm run db:seed:demo            # DEMO data: simulated 3PL, sandbox shop, SAMPLE products
OWNER_PASSWORD='choose-a-long-password' npm run create-owner -- --email you@example.com --name "Your Name"
npm run dev                     # http://localhost:3000
npm run jobs:run -- --loop      # background worker (Vercel Cron does this in production)
```

## Commands

| Command | What it does |
|---|---|
| `npm test` | 155 tests against a disposable Postgres (`TEST_DATABASE_URL`, wiped each run) |
| `npm run simulate` | SIMULATED 12-hour LIVE against the sandbox (`SIM_SALES=1000 SIM_MULTI=1` for two suppliers); writes `docs/SIMULATION_*.md` |
| `npm run typecheck` / `npm run build` | Type check / production build |
| `npm run db:backup` / `npm run db:restore-verify` | Logical backup / restore into a disposable DB and verify |

## Documentation

- `docs/IMPLEMENTATION_REPORT.md` — architecture, modules, safety design, phase log
- `docs/TEST_RESULTS.md` — what is tested and the latest results
- `docs/DEPLOYMENT.md` — exact Neon + Vercel + storage deployment steps
- `docs/TIKTOK_API_SETUP.md` — Partner Center app, scopes, webhooks, endpoint verification
- `docs/FINAL_REPORT.md` — latest implementation report: what was built, tested, blocked, and what to provide
- `docs/SUPPLIER_ONBOARDING.md` — onboarding suppliers, multi-supplier sourcing and switching
- `docs/CJDROPSHIPPING_SETUP.md` — the CJdropshipping connector and what it needs
- `docs/PRODUCTION_BLOCKERS.md` — what must happen before real operations
- `docs/INTEGRATION_VERIFICATION_CHECKLIST.md` — step-by-step real-integration verification
- `docs/SIMULATION_REPORT.md` — latest simulation output (simulation only)
