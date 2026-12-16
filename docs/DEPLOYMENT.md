# Deployment (Neon + Vercel)

Deploying does **not** start real operations: the app boots in DEMO mode. Real TikTok writes, paid
labels and supplier dispatch require the owner's explicit steps in `PRODUCTION_BLOCKERS.md`.

## 1. Database — Neon

1. Create a Neon project (region near your Vercel region, e.g. `us-east-2`). Database name `bidonice`.
2. Copy two connection strings: the **pooled** one (host contains `-pooler`) → `DATABASE_URL`, and the **direct** one → `DIRECT_URL`. Both with `?sslmode=require`.
3. Enable point-in-time restore (Neon "History retention") of at least 7 days.
4. Create a separate Neon **branch** for staging/testing; never run `npm test` or `npm run simulate` against production (both wipe their database; the scripts refuse when the URL equals `DATABASE_URL`).

## 2. Private storage for labels

Shipping labels contain customer names and addresses.

1. Create a private S3 bucket (or Cloudflare R2): Block Public Access ON, no bucket policy granting public reads, default encryption ON.
2. Lifecycle rule: expire objects under `labels/` after the label retention period (default 30 days) and under `evidence/` after 90 days. The app also deletes them via the retention job.
3. Create an IAM user/token restricted to `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on that bucket only.
4. Set `STORAGE_DRIVER=s3`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_ENDPOINT` for R2).
   Objects are additionally encrypted by the app with `ENCRYPTION_KEY` before upload.
   (`STORAGE_DRIVER=database` works for small volumes; `local` is development only and does not work on Vercel.)

## 3. Secrets

Generate once and store in a password manager:

```bash
openssl rand -base64 32   # ENCRYPTION_KEY
```

```bash
openssl rand -hex 32      # HASH_SECRET
```

```bash
openssl rand -hex 24      # CRON_SECRET
```

`ENCRYPTION_KEY` encrypts TikTok tokens, buyer addresses and stored labels. Losing it makes that data
unreadable; changing it requires re-connecting TikTok and drops access to stored labels. Keep it out
of backups of the database.

## 4. Vercel

1. Import the Git repository into Vercel (Framework: Next.js). Node.js 22.
2. Project → Settings → Environment Variables: add every variable from `.env.example` for **Production** (and Preview with a staging Neon branch). Leave `TIKTOK_*` empty until step 6.
3. `vercel.json` already sets the build command (`prisma migrate deploy` then `next build`) and a cron calling `/api/cron/tick` every minute. Per-minute crons need a Vercel **Pro** plan; on Hobby, crons run at most daily, which is not enough for fulfillment — use Pro or an external scheduler that calls `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET` every minute.
4. Deploy. Check `https://<your-domain>/api/health` returns `{"ok":true}`.
5. Set `APP_URL` to the final HTTPS domain and redeploy.

## 5. First owner account

Run once from your machine against the production database (direct URL):

```bash
DATABASE_URL="<DIRECT_URL>" OWNER_PASSWORD='<a long unique password>' npm run create-owner -- --email you@yourdomain.com --name "Your Name"
```

Then sign in at `https://<your-domain>/login`. Create manager/host accounts from **Employees**, and
supplier portal logins from each supplier's page. Optionally seed supplier profile placeholders:

```bash
DATABASE_URL="<DIRECT_URL>" npm run db:seed
```

(`db:seed` creates only DEMO-mode settings and unconfigured supplier profiles. Do **not** run `db:seed:demo` in production — it adds SAMPLE products and a simulated 3PL.)

## 6. Connect TikTok Shop

Follow `TIKTOK_API_SETUP.md`, set `TIKTOK_APP_KEY` / `TIKTOK_APP_SECRET` (and `TIKTOK_SERVICE_ID` if applicable), redeploy, then **Settings → Connect TikTok Shop**.

## 7. Email alerts (optional)

Create a Resend API key with a verified sending domain; set `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`. Critical alerts and the daily report are emailed; everything also appears in the dashboard.

## 8. Backups

- Neon point-in-time restore is the primary mechanism.
- Weekly logical backup to private storage, and a quarterly restore test:

```bash
DIRECT_URL="<DIRECT_URL>" npm run db:backup -- ./backups
```

```bash
VERIFY_DATABASE_URL="<disposable database URL>" npm run db:restore-verify -- ./backups/bidonice-YYYYMMDDTHHMMSSZ.dump
```

## 9. Updating

Push to the production branch → Vercel builds, applies pending migrations (`prisma migrate deploy`), and deploys. Migrations are additive; review any destructive migration before merging. Use **Emergency pause** in the header before risky maintenance; pending orders are kept and resume afterwards.
