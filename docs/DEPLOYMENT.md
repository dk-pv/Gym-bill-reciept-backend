# Deployment & Operations Guide

BAR N BOX Gym Billing System consists of:

| Component | Stack | Production Host |
| --- | --- | --- |
| **Web app** | Next.js 16.5 (App Router, React 19, TypeScript, Tailwind CSS 4) | Vercel (`https://gym-bill-reciept.vercel.app`) |
| **Mobile app** | Capacitor Android WebView loading the hosted Vercel URL | Android APK (`com.barnbox.billing`) |
| **API** | NestJS 12 (Node.js 22+, TypeScript, Prisma 7, `@prisma/adapter-pg`) | Render (`https://gym-bill-reciept-backend.onrender.com`) |
| **Database** | Neon PostgreSQL 18.7, `UTF8`, dedicated schema `gym_billing` | Neon |

> [!NOTE]
> Never commit `.env`, `.env.local`, database credentials, JWT secrets, or Google Sheets service-account JSON keys. This document lists environment variable **names** only.

---

## 1. Status Overview: Verified vs. Manual Action Required

### Verified in Repository / Read-Only Checks

- Email-only `ADMIN` and `STAFF` authentication with Argon2id password hashing, HttpOnly JWT access/refresh cookies, session revocation, per-account in-memory login backoff (`5` free failures / 15-min window, escalating `60s -> 300s -> 900s` cooldown cap), and 30-day expired/revoked `admin_sessions` pruning.
- Strict CSRF header (`x-csrf-protection: 1`), RFC 6454 exact `CORS_ORIGINS` validation (no wildcard `*`), DNS-rebinding host allowlist (`ALLOWED_HOSTS`), and global `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`).
- Route-level PDF rate limiting (`20/min`) + concurrency cap (`3` simultaneous renders, `Retry-After: 5`).
- Consolidated image upload validation (`StorageService.validateImage`) with EXIF/XMP/IPTC/GPS stripping via `sharp`, preserving orientation, transparency, and PDF compatibility (`200 KB` PNG/JPEG on `PUT /api/v1/settings/logo`; `500 KB` PNG/JPEG/WebP on `POST /api/v1/admin/assets`).
- Startup validation enforcing `JWT_ACCESS_SECRET` >= 32 characters (and explicit `JWT_REFRESH_SECRET` >= 32 characters) outside `NODE_ENV=test`, plus strict integer parsing for `PORT`, `TRUST_PROXY`, `JWT_ACCESS_TTL_SECONDS`, and `JWT_REFRESH_TTL_SECONDS`.
- Frontend security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, production `HSTS`) and `Content-Security-Policy-Report-Only`.
- Optional Vercel same-origin `/api/v1/*` rewrite proxy implemented in `gym-billing-system/next.config.ts` (activated when `BACKEND_API_URL` is set).
- `backend/scripts/seed-admin.mjs` updated for email-only auth (`ADMIN_EMAIL` required, normalized lowercase, strong password check).
- Live Neon database read-only audit confirmed PostgreSQL 18.7, `UTF8`, 17 tables, 55 indexes, and **14/14 Prisma migrations applied** in schema `gym_billing`.

### Requires Manual Configuration in External Dashboards

These cannot be inspected or changed from the repository alone:

- [ ] **Render dashboard:** Confirm `JWT_ACCESS_SECRET` is >= 32 characters (and optionally add a distinct `JWT_REFRESH_SECRET` >= 32 characters).
- [ ] **Render dashboard:** Confirm `TRUST_PROXY` is a valid non-negative integer (`2` when routing through Vercel `/api/v1` proxy, `1` when called directly).
- [ ] **Render dashboard:** Confirm `COOKIE_SAME_SITE=lax` and `COOKIE_PARTITIONED=false` once the Vercel same-origin proxy is active.
- [ ] **Vercel dashboard:** Set `BACKEND_API_URL=https://gym-bill-reciept-backend.onrender.com` and `NEXT_PUBLIC_API_URL=/api/v1`, then trigger a production rebuild so cookies become strictly first-party.
- [ ] **Neon Console:** Check your project's Point-in-Time Restore (PITR) history retention window (Free, Launch, and Scale plans differ).
- [ ] **Neon Console / off-site storage:** Schedule automated encrypted logical `pg_dump` backups outside Neon and run one branch restore drill.
- [ ] **External uptime monitor (e.g., UptimeRobot / Better Stack):** Add an HTTP check against `GET https://gym-bill-reciept-backend.onrender.com/api/v1/health` every 5 minutes (alerting on non-200 or timeout).
- [ ] **Browser / device QA after deploy:** Review console for any `Content-Security-Policy-Report-Only` reports across desktop Chrome/Edge, Edge InPrivate, iPhone Safari, and Android Capacitor WebView before switching CSP to enforcing mode.
- [ ] **Optional (`DEP-2`):** Plan migration of Render runtime `DATABASE_URL` to a least-privilege PostgreSQL role (keeping the schema owner only in `DATABASE_URL_UNPOOLED`).

---

## 2. Environment Variables

### Backend (Render)

| Variable | Recommended Production Value / Requirement |
| --- | --- |
| `NODE_ENV` | `production` |
| `HOST` | `0.0.0.0` (Render binds `PORT` automatically) |
| `PORT` | Assigned by Render (`4000` local fallback; integer `1..65535`) |
| `DATABASE_URL` | **Pooled** Neon URL (`-pooler` host) with `?sslmode=verify-full&channel_binding=require` |
| `DATABASE_URL_UNPOOLED` | **Direct** Neon URL (owner role) — used only for migrations and `pg_dump` |
| `CORS_ORIGINS` | Exact frontend origin(s), e.g. `https://gym-bill-reciept.vercel.app` (no trailing slash, no `*`) |
| `ALLOWED_HOSTS` | Allowed `Host` headers (Render adds `RENDER_EXTERNAL_HOSTNAME` automatically when unset) |
| `TRUST_PROXY` | Integer `0..10`: `2` behind Vercel rewrite proxy + Render, `1` behind Render alone |
| `JWT_ACCESS_SECRET` | Random secret, **minimum 32 characters** (startup fails otherwise outside `test`) |
| `JWT_REFRESH_SECRET` | Optional distinct random secret, **minimum 32 characters** (falls back to HMAC derivation if unset; distinct secret recommended) |
| `JWT_ACCESS_TTL_SECONDS` | Optional integer `60..86400` (default `900`) |
| `JWT_REFRESH_TTL_SECONDS` | Optional integer `300..2592000` (default `604800`) |
| `COOKIE_SAME_SITE` | `lax` with Vercel same-origin `/api/v1` proxy (legacy cross-site mode requires `none`) |
| `COOKIE_SECURE` | `true` in production |
| `COOKIE_PARTITIONED` | `false` with Vercel same-origin `/api/v1` proxy |
| `SWAGGER_ENABLED` | Leave unset or `false` in production |
| `GOOGLE_SHEETS_ID` / `GOOGLE_SHEETS_TAB` / `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | Optional Google Sheets sync (see [GOOGLE-SHEETS.md](GOOGLE-SHEETS.md)) |
| `OBJECT_STORAGE_*` | Optional S3/R2 storage for media assets; omits cleanly to PostgreSQL `BYTEA` (never ephemeral local disk) |

> [!WARNING]
> Because `AppConfig` now enforces `JWT_ACCESS_SECRET.length >= 32` and strict integer parsing on `TRUST_PROXY`, `PORT`, `JWT_ACCESS_TTL_SECONDS`, and `JWT_REFRESH_TTL_SECONDS`, confirm the live Render values **before** deploying this release.

### Frontend (Vercel)

| Variable | Recommended Production Value |
| --- | --- |
| `BACKEND_API_URL` | `https://gym-bill-reciept-backend.onrender.com` (server-side rewrite target, no trailing slash) |
| `NEXT_PUBLIC_API_URL` | `/api/v1` (inlined at build time — rebuild whenever changed) |

Never place database URLs, JWT secrets, or service-account credentials in any `NEXT_PUBLIC_*` variable.

---

## 3. Build, Migration & Release Sequence

Always deploy in this order so running code never expects missing columns or tables:

1. **Confirm backup / PITR availability** in the Neon Console (§4).
2. **Check migration status (read-only):**
   ```bash
   cd backend
   npm run db:migrate:status
   ```
   Verify the datasource host matches the dedicated `gym_billing` database.
3. **Apply pending additive migrations** (uses `DATABASE_URL_UNPOOLED` and runs `check-dedicated-db.mjs` first):
   ```bash
   npm run db:migrate:deploy
   ```
   Never run `prisma migrate dev`, `prisma migrate reset`, or `prisma db push` against Neon.
4. **Build and deploy the backend** on Render:
   - Build command: `npm ci && npm run build` (`prisma generate && nest build`)
   - Start command: `npm run start:prod` (`node dist/main.js`)
5. **Verify backend health:**
   ```bash
   curl -i https://gym-bill-reciept-backend.onrender.com/api/v1/health
   ```
   Expect HTTP `200` with `{"status":"ok","database":"up","schema":"ready"}`.
   - `503` with `"database":"down"` means Neon is unreachable or credentials failed.
   - `503` with `"schema":"not set up"` lists pending migrations that must be applied.
6. **Build and deploy the frontend** on Vercel:
   - Build command: `npm ci && npm run build`
   - Ensure `BACKEND_API_URL` and `NEXT_PUBLIC_API_URL=/api/v1` are set before building.
7. **Smoke test:**
   - Open `https://gym-bill-reciept.vercel.app` and verify login, session refresh, logout, receipt preview/creation, PDF download (thermal & A4), logo transparency/orientation, Member create/edit duplicate WhatsApp check, and Admin Audit Log filtering.
   - Test on desktop browser, Edge InPrivate, iPhone Safari, and Android Capacitor WebView.
   - Inspect DevTools console for any `Content-Security-Policy-Report-Only` violation reports.

### Emergency Admin Bootstrap

If bootstrapping a fresh database (never run with `--force` on live production unless intentionally resetting credentials):

```bash
cd backend
npm run build
# Set ADMIN_EMAIL, ADMIN_FULL_NAME (optional), and ADMIN_PASSWORD in shell or .env
npm run admin:seed
```

`seed-admin.mjs` requires a valid `ADMIN_EMAIL` (`ADMIN_USERNAME` is retired), normalizes it to lowercase, enforces uppercase + lowercase + digit (8+ chars), skips existing admins without `--force`, and never prints passwords or hashes.

The optional startup bootstrap in `AuthService.onModuleInit()` also uses `ADMIN_EMAIL` + `ADMIN_PASSWORD` (never `ADMIN_USERNAME`), runs only when the `admins` table is empty, enforces the same strong password and email checks, and logs only safe error categories without passwords, hashes, or raw email addresses.

---

## 4. Neon Backup, PITR & Restore Drill

### Point-in-Time Restore (PITR)

1. Open the **Neon Console** -> your gym billing project -> **Settings** / **Branches**.
2. Record the active plan's history retention window (e.g., 24 hours, 7 days, or 30 days).
3. To inspect or recover a past state without overwriting live data, create a **new branch** from the desired timestamp and test against it first.

### Scheduled Off-Site Logical Backups

Schedule a nightly or weekly encrypted backup outside Neon using the direct (`DATABASE_URL_UNPOOLED`) URL:

```bash
pg_dump "$DATABASE_URL_UNPOOLED" \
  --schema=gym_billing \
  --format=custom \
  --file="gym_billing-$(date +%F).dump"
# Encrypt before uploading to off-site object storage (e.g., age, gpg, or KMS-encrypted S3/R2 bucket).
```

### Restore Drill Procedure (Never Overwrite Live Data)

1. Create a fresh empty Neon branch or temporary PostgreSQL database.
2. Restore the dump:
   ```bash
   pg_restore --dbname "<disposable-database-url>" --no-owner --clean --if-exists gym_billing-YYYY-MM-DD.dump
   ```
   *(Drop `--clean --if-exists` if restoring into a completely empty schema.)*
3. Verify table counts (`admins`, `members`, `membership_history`, `receipts`, `receipt_items`, `_prisma_migrations`).
4. Point a local/staging backend instance at the restored database, start it, and verify `GET /api/v1/health` returns `200`, login succeeds, and a historical receipt PDF renders properly.
5. Delete the disposable restore branch once verified.

---

## 5. Uptime Monitoring & Alerting

Configure an external monitoring service (e.g., **UptimeRobot**, **Better Stack**, or **Checkly**):

- **Target URL:** `https://gym-bill-reciept-backend.onrender.com/api/v1/health`
- **Method:** `GET`
- **Interval:** Every `5 minutes`
- **Timeout:** `15 seconds` (accounts for occasional Neon cold wake-up)
- **Expected status:** HTTP `200`
- **Keyword check (optional):** `"schema":"ready"`
- **Alert channel:** Email / SMS / Slack on 2 consecutive failures (`503` or timeout)

Also consider a lightweight frontend check on `https://gym-bill-reciept.vercel.app/login` (expects HTTP `200`).

> [!NOTE]
> `GET /api/v1/health` is intentionally exempt from rate limiting and exposes no secrets, member data, or stack traces. Logs go to stdout/stderr with PII redacted by `QuietErrorsFilter`.

---

## 6. Scaling & Security Notes

- **Single-instance limit:** Rate limits (`ThrottlerModule`), login backoff (`LoginBackoffTracker`), PDF concurrency limiting (`MAX_CONCURRENT_PDF_RENDERS = 3`), and bulk membership sync caching (`60s` per IST day) live in Node process memory. Move throttler and login backoff to Redis/DB before running more than one backend instance.
- **Least-privilege DB role (`DEP-2`, future hardening):** If Render currently connects using the Neon schema owner role in `DATABASE_URL`, plan a separate maintenance window to create a restricted `gym_billing_app` role granting only the required `SELECT`/`INSERT`/`UPDATE`/`DELETE` privileges on `gym_billing` tables (remembering `admin_sessions` pruning and receipt hard-delete require `DELETE` on `admin_sessions`, `sheet_sync`, `receipt_items`, and `receipts`).
- **CSP rollout:** Once production logs and device QA confirm zero unexpected reports from `Content-Security-Policy-Report-Only`, promote the header in `gym-billing-system/next.config.ts` to `Content-Security-Policy` in a dedicated change.
