# Deployment

The system has three parts:

| Part | What it is | Where |
|---|---|---|
| Web app | Next.js in `gym-billing-system/`. Static pages; all data is fetched from the API by the browser. | `next start` on the same machine or network as the API, or a static/Node host |
| API | NestJS in `backend/`, a long-running Node process | The front-desk PC, a server on the gym's network, or a Node host in the same region as the database |
| Database | PostgreSQL in a **dedicated Neon database**, schema `gym_billing` | Neon |

Names like `app.example.com` below are placeholders.

## 1. Access control: decide before production

**Phase 1 has no login.** Anyone who can reach the API can do all of the following:

- create receipts
- void and reissue them
- read every receipt, including members' names and phone numbers
- change the catalogue and prices, and (through the API) the settings and the logo
- see the Google Sheets sync status and retry it

The CORS and CSRF-header checks only stop *other websites in a browser*. They do not stop a script, `curl`, or anyone else on the network.

> **Do not put the API (or the web app) on a public URL until the client has approved one of the access-control options below.** Without one, Phase 1 is not production-ready.

The options, to be decided with the client. None of them is implemented in Phase 1.

| Option | What it means | Code change |
|---|---|---|
| A. One front-desk PC | API and web app both run on the PC. The API listens on `127.0.0.1` by default, so it is reachable only from that PC, and answers only to `localhost` / `127.0.0.1` host names (`ALLOWED_HOSTS`). Start the web app with `next start -H 127.0.0.1`. `CORS_ORIGINS=http://localhost:3000`. Back up the database (§10). | None (this is the Phase 1 setup) |
| B. Private network only | API on a machine in the gym's network, with a firewall rule that allows only the front-desk devices to reach its port. Not reachable from the internet. | None |
| C. Network-level gate | Both apps behind a VPN or an access proxy that admits only approved staff devices or accounts. | None in the app; infrastructure work |
| D. Application login | Admin login, protected APIs, sessions, and roles if needed. See [FUTURE-LOGIN.md](FUTURE-LOGIN.md). | Yes: a separate phase |

Option A is the smallest step for a single front desk. Options C and D are needed before anything is reachable from the internet.

## 2. Connect a dedicated Neon database

The Neon database currently in `backend/.env` belongs to **another application** (CRM tables in `public`). The gym must get its own database. The migration has never been applied anywhere except throwaway test databases.

Steps, to be run only once the client approves database deployment:

1. **Create the database.** In the Neon console, create a new project for gym billing, in the region closest to where the API will run. Neon creates a database and an owner role.
2. **Copy both connection strings.** From the project's *Connect* dialog, copy the **pooled** string (its host contains `-pooler`) and the **direct** string. Keep them private.
3. **Update `backend/.env`.**
   - Set `DATABASE_URL` to the pooled string and `DATABASE_URL_UNPOOLED` to the direct string.
   - Keep the old values somewhere safe first.
   - In both strings, change `sslmode=require` to `sslmode=verify-full`. The driver (pg 8) already checks the certificate and host name for `require`, but warns that pg 9 will stop checking them; `verify-full` keeps the check and ends the warning.
   - Never commit `.env`.
4. **Check the target before migrating:**

   ```bash
   cd backend
   npm run db:migrate:status
   ```

   This is read-only.
   - The `Datasource` line must show the **new** project's host, with schema `gym_billing`.
   - It should list both migrations, `20261214000000_init` and `20261215000000_sheets_sync_and_bnb_details`, as not yet applied.
   - If it shows the CRM database's host, stop and fix `.env`.
5. **Apply the migration:**

   ```bash
   npm run db:migrate:deploy
   ```

   It first runs `npm run db:check` (`scripts/check-dedicated-db.mjs`), which refuses to continue if the database has tables outside `gym_billing` (for example the CRM's) or is not UTF8 (Tamil and Malayalam names need UTF8). Then it applies both migrations:
   - `20261214000000_init`: the schema `gym_billing` and its tables, plus `_prisma_migrations`.
   - `20261215000000_sheets_sync_and_bnb_details`: the `sheet_sync` table (Google Sheets queue), two consistency checks, and the BAR N BOX business details (name, address, phone, `BNB` prefix, footer, GST off) as the settings row, if none exists yet.

   Both are additive: nothing is dropped or reset.
6. **Create the restricted app role** (§7). Then point `DATABASE_URL` at that role, keeping the pooled host. Leave the owner role only in `DATABASE_URL_UNPOOLED`.
7. **Start the API and check it:**
   - Check `GET /api/v1/health`.
   - Enter the items and prices through the API (README, *Items, voids and older receipts*).
   - Issue one test receipt, check it in the Google Sheet (docs/GOOGLE-SHEETS.md), then void it.

Nothing in these steps touches the CRM database.

## 3. Environment

### API

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Pooled URL of the dedicated database, using the app role from §7 |
| `DATABASE_URL_UNPOOLED` | Direct URL for the owner role. Needed only where migrations run. |
| `CORS_ORIGINS` | The web app's exact origin, e.g. `http://localhost:3000` or `https://app.example.com`, with no trailing slash |
| `PORT` | `4000`, or whatever the host assigns |
| `HOST` | Default `127.0.0.1` (option A). Change only for option B or C, never to expose the API publicly. |
| `ALLOWED_HOSTS` | Host names the API answers to. Default `localhost,127.0.0.1`; other `Host` headers get 421 (blocks DNS-rebinding pages). |
| `TRUST_PROXY` | Number of proxies in front of the API (usually `1` behind one). Without it, every client shares one IP for rate limiting. |
| `SWAGGER_ENABLED` | Leave unset: API docs are off unless it is `true` |
| `GOOGLE_SHEETS_ID`, `GOOGLE_SHEETS_TAB`, `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | Google Sheets history; see [GOOGLE-SHEETS.md](GOOGLE-SHEETS.md). The key file stays outside the repository. |

Keep these in `.env` (gitignored) or the host's secret settings. Never put them in the repository or in the web app.

### Web app

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | The API's URL, e.g. `http://localhost:4000/api/v1` |

This value is **inlined at build time**: set it before `next build`, and rebuild whenever it changes. It is public, so it must never contain a credential.

## 4. Build and start

```bash
# API
npm ci
npm run build                 # prisma generate + nest build
npm run db:migrate:deploy     # release step (§6), once per release
npm run start:prod            # node dist/main.js

# Web app
npm ci
npm run build
npm run start -- -H 127.0.0.1  # port 3000, this PC only
```

On a single PC, both can be kept running with a Windows service wrapper or a process manager such as pm2.

## 5. HTTPS and CORS

- Use HTTPS whenever traffic leaves the PC (options B and C). Plain `http://localhost` is fine for option A.
- Phase 1 uses no cookies or tokens, so the web app and the API may be on different hosts. `CORS_ORIGINS` must list the web app's exact origin.
- The API rejects any request that changes data unless it carries `x-csrf-protection: 1` and an allowed `Origin`. The web app's API client sends both.

## 6. Database migrations

- Run `npm run db:migrate:deploy` with `DATABASE_URL_UNPOOLED` (the direct endpoint, owner role). Run it once per release, before the new API version starts.
- `migrate deploy` applies only the committed files in `prisma/migrations` and never resets anything. Check the target first with `npm run db:migrate:status`.
- **Never** run `prisma migrate dev`, `prisma migrate reset` or `prisma db push` against Neon.

## 7. Least-privilege database role

The running API never deletes rows or changes the schema. Run this as the owner role after the first migration:

```sql
CREATE ROLE gym_billing_app LOGIN;
-- Set its password from psql so it never lands in SQL history:
--   \password gym_billing_app

GRANT CONNECT ON DATABASE "<database name>" TO gym_billing_app;
GRANT USAGE ON SCHEMA gym_billing TO gym_billing_app;

GRANT SELECT, INSERT, UPDATE ON
  gym_billing.gym_settings,
  gym_billing.catalogue_items,
  gym_billing.receipt_counters,
  gym_billing.receipts
TO gym_billing_app;

-- Append-only tables.
GRANT SELECT, INSERT ON gym_billing.receipt_items, gym_billing.logos TO gym_billing_app;
```

Notes:

- Create the role with SQL, as above. Roles created in the Neon console become members of `neon_superuser`. Check in the console that `gym_billing_app` is not a member.
- A future migration that adds a table must also grant on it.
- The immutability trigger also stops the owner from deleting receipts or logos by mistake. It is a guard against mistakes, not a security boundary: the owner can drop it.

## 8. Connection pooling

- The API uses the **pooled** endpoint through `@prisma/adapter-pg`, with at most 10 connections per instance (the `pg` default).
- Receipt transactions hold one server connection for their whole duration, which PgBouncer's transaction mode supports.
- Migrations use the **direct** endpoint.
- Neon computes can scale to zero. The first request after an idle period waits for a cold start; the connect timeout is 10 s.
- **Not yet tested against Neon.** All automated tests ran on a local PostgreSQL 17. Run the step 7 check in §2 after connecting.

## 9. Health checks and logging

- `GET /api/v1/health` is not rate-limited. It returns:
  - `200 {"status":"ok","database":"up","schema":"ready"}` when the database is reachable and has every migration applied;
  - `503` with `"database":"down"` when the database cannot be reached;
  - `503` with `"schema":"not set up"` and the `pending` migration names when it is reachable but not migrated (for example the wrong database).
- At start, the API logs an error if the database is not set up, and a warning if it also holds other apps' tables. While the database is unreachable or not set up, requests that need it answer `503` with a plain message ("Cannot connect to the receipt database…" or "The receipt database is not set up…"), and the log names the missing table.
- Logs go to stdout and stderr. They record:
  - startup
  - each receipt issued, reissued or voided, with receipt number or ID and the client IP
  - unexpected errors: the route, the error type and code, and the app code where it failed. The message is left out, because database errors quote the data. Responses only say "Internal server error".

  Member details, void reasons and secrets are not logged.
- A Node `DeprecationWarning` about `client.query()` comes from inside `@prisma/adapter-pg` (upstream) and is harmless.

## 10. Backup and restore

- **Neon point-in-time restore:** check your plan's history retention in the Neon console. To look at a past state, create a branch from that point in time.
- **Logical backups**, for example nightly, stored encrypted outside Neon:

  ```bash
  pg_dump "$DATABASE_URL_UNPOOLED" --schema=gym_billing --format=custom --file=gym_billing-$(date +%F).dump
  ```

- **Restore** into a new, empty database or Neon branch, never on top of live data:

  ```bash
  pg_restore --dbname "<new database URL>" --no-owner gym_billing-YYYY-MM-DD.dump
  ```

  Then re-run the grants in §7, point `DATABASE_URL` at the restored database, and check `/api/v1/health`.
- Test a restore once before relying on it.

## 11. Go-live checklist

- [ ] Access-control option chosen and approved (§1). Until then, no public URL.
- [ ] Dedicated Neon database created; `.env` updated; `db:migrate:status` checked; migration applied (§2).
- [ ] `gym_billing_app` role created and used in `DATABASE_URL` (§7).
- [ ] API environment set (§3); the web app built with the right `NEXT_PUBLIC_API_URL`.
- [ ] Items and prices entered, and every `TEST - ` item retired (`active: false`): until then the API refuses to save any receipt. Logo uploaded through the API if the client wants one.
- [ ] Mixcase licensed and installed, or the Noto Sans substitute accepted in writing ([FONTS.md](FONTS.md)).
- [ ] Google Sheet shared with the service account; header chip shows "Sheets: up to date" after a test receipt ([GOOGLE-SHEETS.md](GOOGLE-SHEETS.md)).
- [ ] Smoke check:
  - issue a test receipt (live preview, then Save and confirm)
  - open the 80 mm PDF
  - print on the real 80 mm printer; if the left edge is cut, set the printout offset (`gym-billing-system/README.md`, *Printing*)
  - share it on WhatsApp from the front-desk PC and from a phone
  - void the test receipt and check its row in the sheet says VOID
- [ ] Backups scheduled; one restore tested.
- [ ] GST left **off** until everything in [GST.md](GST.md) is confirmed.
- [ ] Only one API instance running (rate-limit counters are in memory).
