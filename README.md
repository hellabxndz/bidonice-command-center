# BidOnIce Command Center

Operations platform for BidOnIce's TikTok Shop LIVE jewelry business: order intake from TikTok,
inventory reservations, buyer consolidation, TikTok Shipping labels, supplier/3PL fulfillment,
carrier tracking, returns, and real-vs-estimated profit — with a supplier portal and role-based access.

Products can be **owned** (stock you bought and received at an approved US warehouse) or **dropship**
(supplier-stock planning and sandbox simulation only). Multiple suppliers can directly fulfill owned
inventory, with separate warehouses, SKU mappings and status updates. Real US orders use only the
approved, mapped ship-from location — see `docs/SUPPLIER_ONBOARDING.md`.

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
| `npm test` | Regression suite against a disposable Postgres (`TEST_DATABASE_URL`, wiped each run) |
| `npm run simulate` | SIMULATED 12-hour LIVE with 240 sales against the sandbox; writes `docs/SIMULATION_REPORT.md` |
| `npm run typecheck` / `npm run build` | Type check / production build |
| `npm run db:backup` / `npm run db:restore-verify` | Logical backup / restore into a disposable DB and verify |

## Documentation

- `docs/IMPLEMENTATION_REPORT.md` — architecture, modules, safety design, phase log
- `docs/TEST_RESULTS.md` — what is tested and the latest results
- `docs/DEPLOYMENT.md` — exact Neon + Vercel + storage deployment steps
- `docs/TIKTOK_API_SETUP.md` — Partner Center app, scopes, webhooks, endpoint verification
- `docs/SUPPLIER_ONBOARDING.md` — onboarding a supplier/3PL (Everful, JB Jewelry, others)
- `docs/PRODUCTION_BLOCKERS.md` — what must happen before real operations
- `docs/INTEGRATION_VERIFICATION_CHECKLIST.md` — step-by-step real-integration verification
- `docs/SIMULATION_REPORT.md` — latest simulation output (simulation only)
