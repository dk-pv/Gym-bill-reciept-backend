# BAR N BOX Gym Billing API (NestJS)

REST API behind the BAR N BOX Gym Billing and Member Management System: email-based Admin/Staff authentication, RBAC, member management, sequential membership scheduling, membership plans, catalogue/products, server-calculated quotes, gapless receipt numbering, PDF generation (80 / 100 / 120 mm thermal & A4), edit & reissue, permanent hard-delete with minimal audit logging, logo/asset uploads with EXIF stripping, and security audit logs.

- NestJS 12 (ESM), Prisma 7 with PostgreSQL (Neon), Vitest and Supertest
- All routes are under `/api/v1`. Swagger UI at `/api/docs` is **off** unless `SWAGGER_ENABLED=true`.
- All tables live in the PostgreSQL schema **`gym_billing`**.
- **Authentication is mandatory** across application routes (`ADMIN` and `STAFF` roles using HttpOnly JWT access/refresh cookies and Argon2id password hashes). There is no public registration.

Other docs: [DEPLOYMENT.md](docs/DEPLOYMENT.md), [FONTS.md](docs/FONTS.md), and [GST.md](docs/GST.md).

## Requirements

- Node.js 22.12 or newer (note: `@capacitor/cli@9.x` in the frontend requires Node.js 24+ when running `cap` commands).
- PostgreSQL 15+ (production runs on a dedicated Neon PostgreSQL database, schema `gym_billing`, `UTF8`).
- Automated E2E tests start an isolated local PostgreSQL 17 instance and never touch Neon.

## Setup

```bash
npm install
cp .env.example .env        # fill in real values; never commit .env
npm run build               # generates the Prisma client and compiles to dist/
```

### Environment Variables (names only)

| Name | Required | Purpose |
| --- | :---: | --- |
| `DATABASE_URL` | yes | Pooled Neon URL (host contains `-pooler`). Used by the running API. |
| `DATABASE_URL_UNPOOLED` | migrations | Direct Neon URL. Used only by `prisma migrate` and `pg_dump`. |
| `CORS_ORIGINS` | yes | Exact browser origin(s), comma-separated. No trailing slash, no `*`. |
| `JWT_ACCESS_SECRET` | prod | Random secret, **minimum 32 characters** outside `test`. |
| `JWT_REFRESH_SECRET` | optional | Distinct random secret (32+ chars recommended; falls back to HMAC derivation if unset). |
| `COOKIE_SAME_SITE` | prod | `lax` with Vercel same-origin `/api/v1` proxy (`none` only for cross-site setups). |
| `COOKIE_SECURE` | prod | `true` in production. |
| `COOKIE_PARTITIONED` | prod | `false` with Vercel same-origin `/api/v1` proxy. |
| `PORT` | no | Integer `1..65535`, default `4000`. |
| `HOST` | no | Default `127.0.0.1` locally; `0.0.0.0` in cloud hosts like Render. |
| `ALLOWED_HOSTS` | no | Allowed `Host` headers (`RENDER_EXTERNAL_HOSTNAME` is included automatically on Render). |
| `TRUST_PROXY` | prod | Integer `0..10`: `2` behind Vercel `/api/v1` proxy + Render, `1` behind Render alone. |
| `SWAGGER_ENABLED` | no | `true` serves OpenAPI docs at `/api/docs`. Leave unset/`false` in production. |
| `ADMIN_EMAIL` | bootstrap | Required for `npm run admin:seed` and optional `onModuleInit()` first-admin bootstrap (`ADMIN_USERNAME` is retired). |
| `ADMIN_PASSWORD` | bootstrap | Strong password (8+ chars with uppercase, lowercase, and a number) for `npm run admin:seed` or initial empty-DB bootstrap. |
| `ADMIN_FULL_NAME` | no | Optional display name for `npm run admin:seed` (default `Admin`). |
| `OBJECT_STORAGE_*` | optional | S3/R2 storage for uploaded logos/assets; falls back cleanly to PostgreSQL `BYTEA` (never local disk). |

## Database & Migrations

```bash
npm run db:migrate:status   # read-only: checks target host and applied migrations
npm run db:migrate:deploy   # verifies dedicated UTF8 DB, then applies pending additive migrations
```

There are **14** committed migrations in `prisma/migrations/`. Never run `prisma migrate dev`, `prisma migrate reset`, or `prisma db push` against Neon.

## Initial Admin Account (`ADMIN_EMAIL`)

There is no public signup. Both account creation paths use **email-based authentication** (`ADMIN_EMAIL`; `ADMIN_USERNAME` is retired):

1. **CLI script (recommended):**
   ```bash
   npm run build
   # Provide ADMIN_EMAIL and ADMIN_PASSWORD (or enter them at the masked prompt)
   npm run admin:seed
   ```
   Normalizes `ADMIN_EMAIL` to lowercase, enforces the shared strong password rule (8+ chars, uppercase, lowercase, and a number), skips existing admins unless `--force` is passed, and never prints passwords or hashes.

2. **Optional startup bootstrap (`AuthService.onModuleInit()`):**
   Runs only when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set **and** the `admins` table is empty. Validates email format and strong password rules, and logs safe non-sensitive errors without exposing passwords, hashes, or raw email addresses.

## Running & Checks

```bash
npm run start:dev    # watch mode
npm run start:prod   # node dist/main.js (after npm run build)
npm run typecheck    # tsc --noEmit
npm run lint         # oxlint --type-aware src/ test/
npm test             # unit tests (Vitest)
npm run test:e2e     # E2E tests against isolated embedded PostgreSQL 17
```

Health check: `GET /api/v1/health` returns `200 {"status":"ok","database":"up","schema":"ready"}` or `503` with a categorized error (no secrets or SQL).

## Key Security Controls

- **Authentication & RBAC:** Email + Argon2id password login, HttpOnly JWT access/refresh cookies with session rotation and DB revocation check on every protected request, `ADMIN` and `STAFF` roles, and unified strong password validation for Admin and Staff creation/reset (`8+` chars, uppercase, lowercase, and a number).
- **Brute-force protection:** IP throttling (`300/min` global, `5/min` login, `20/min` PDF + max 3 concurrent renders) plus bounded in-memory per-account login backoff (`5` free failures / 15-min window, escalating `60s -> 300s -> 900s` cooldown).
- **CSRF & CORS:** Exact RFC 6454 `CORS_ORIGINS` allowlist (no `*`), `x-csrf-protection: 1` header on mutations, DNS-rebinding `ALLOWED_HOSTS` check (`421`).
- **Uploads:** Consolidated `StorageService.validateImage()` with bounds-safe JPEG SOF check, `sharp` EXIF/metadata stripping preserving orientation and PNG/WebP transparency (`200 KB` PNG/JPEG on `PUT /settings/logo`, `500 KB` PNG/JPEG/WebP on `POST /admin/assets`).
- **Receipts & memberships:** Server-side quote hash, gapless atomic `receipt_counters`, idempotency keys, mandatory member + billable item, sequential non-overlapping membership scheduling in `Asia/Kolkata`, Edit & Reissue ownership checks, ADMIN-only transactional hard-delete, and PII-free transaction-safe `audit_logs`.
- **Session hygiene:** Expired and revoked `admin_sessions` retained for 30 days before opportunistic hourly pruning.
- **Error redaction:** `QuietErrorsFilter` strips raw SQL messages, parameters, and query URLs from logs and `500` responses.

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the complete Render/Vercel/Neon deployment checklist, backup/PITR runbook, and uptime monitoring guide.
