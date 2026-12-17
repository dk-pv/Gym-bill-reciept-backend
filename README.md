# BAR N BOX receipt API (NestJS)

This is the REST API behind the BAR N BOX receipt maker: live quotes, saving receipts, PDFs (80 mm and A4), void-and-reissue corrections, and copying every receipt to a Google Sheet. It also serves the fixed price list, the receipt fonts and the logo. The Next.js app in `../gym-billing-system` is its only client.

- NestJS 12 (ESM), Prisma 7 with PostgreSQL (Neon), Vitest and Supertest
- All routes are under `/api/v1`. Swagger UI at `/api/docs` is off unless `SWAGGER_ENABLED=true`.
- All tables are in the PostgreSQL schema **`gym_billing`**.

> **Phase 1 has no login.** Every endpoint, including those that create and void receipts, is open to anything that can reach the API.
>
> Do **not** expose the API on a public URL until an access-control strategy has been approved. Until then:
> - Run it on the front-desk PC. It listens on `127.0.0.1` by default and answers only to the host names `localhost` and `127.0.0.1`.
> - See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#1-access-control-decide-before-production) for the options.
> - See [docs/FUTURE-LOGIN.md](docs/FUTURE-LOGIN.md) for adding login later.

Other docs: [DEPLOYMENT.md](docs/DEPLOYMENT.md), [GOOGLE-SHEETS.md](docs/GOOGLE-SHEETS.md), [FONTS.md](docs/FONTS.md) and [GST.md](docs/GST.md).

## Requirements

- Node.js 22.12 or newer
- PostgreSQL 15 or newer. Use a dedicated Neon database for the gym; the setup steps are in [DEPLOYMENT.md §2](docs/DEPLOYMENT.md#2-connect-a-dedicated-neon-database).
- The tests need no database of their own: they start a throwaway local PostgreSQL.

## Setup

```bash
npm install
cp .env.example .env        # fill in real values; never commit .env
npm run build               # generates the Prisma client and compiles to dist/
```

### Environment variables

| Name | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Pooled Neon URL (host contains `-pooler`). Used by the running API. |
| `DATABASE_URL_UNPOOLED` | for migrations | Direct Neon URL. Used only by `prisma migrate`. |
| `CORS_ORIGINS` | yes | The web app's exact origin(s), comma-separated. `*` is rejected. |
| `PORT` | no | Default `4000`. |
| `HOST` | no | Interface to listen on. Default `127.0.0.1`: reachable from this PC only. |
| `ALLOWED_HOSTS` | no | Host names the API answers to, default `localhost,127.0.0.1`. Other `Host` headers get 421. |
| `NODE_ENV` | prod | `production` |
| `TRUST_PROXY` | prod | Number of reverse proxies in front of the API, usually `1`. Needed for correct client IPs and rate limits. |
| `SWAGGER_ENABLED` | no | `true` serves the API docs at `/api/docs`. Off by default. |
| `GOOGLE_SHEETS_ID`, `GOOGLE_SHEETS_TAB`, `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | no | Google Sheets history ([GOOGLE-SHEETS.md](docs/GOOGLE-SHEETS.md)). Unset: receipts save and wait to be copied. |

The API refuses to start if a required variable is missing.

## Database

The migrations are in `prisma/migrations/`: `20261214000000_init` and `20261215000000_sheets_sync_and_bnb_details`. They have **not been applied to any Neon database**. Until they are, the API starts but answers 503 "The receipt database is not set up", and `/health` lists them as pending.

`prisma.config.ts` adds `?schema=gym_billing` to the migration URL, so Prisma's own `_prisma_migrations` table also goes in that schema.

```bash
npm run db:migrate:status   # read-only: shows the target database and what is applied
npm run db:migrate:deploy   # applies pending migrations (adds tables; never drops)
```

> **Never run `prisma migrate dev`, `prisma migrate reset` or `prisma db push` against Neon.**

Tables:

| Table | Purpose |
|---|---|
| `gym_settings` | One row: business name, address, phone, logo, receipt prefix and footer, GST mode |
| `logos` | Uploaded logos, keyed by SHA-256. Rows can never change or be deleted, so old receipts keep their logo. |
| `catalogue_items` | Fixed price list: name (unique), description, price, GST rate, SAC code, active. Items are never deleted. |
| `receipt_counters` | One receipt-number counter per prefix and financial year |
| `receipts` | Issued receipts, with copies of the member, payment and business details as they were when issued |
| `receipt_items` | Receipt lines, with copies of the item name, price and tax as they were when issued |
| `sheet_sync` | One row per receipt: its Google Sheets copy (`PENDING`, `SYNCED` or `FAILED`), attempts, next try and last error. Created in the same transaction as the receipt. |

The migration also adds CHECK constraints and an immutability trigger:

- Receipts and receipt lines can never be deleted or truncated, and receipt lines never change.
- The only allowed change to a receipt is voiding it once (ISSUED → VOID, with a reason).
- Logo rows can never be changed or deleted.

## First run

1. Apply the migrations to the **dedicated** database (`npm run db:migrate:deploy`, see [DEPLOYMENT.md §2](docs/DEPLOYMENT.md#2-connect-a-dedicated-neon-database)). They also store the BAR N BOX business details, the `BNB` prefix and footer, with GST off.
2. Start the API and the web app.
3. Add the gym's items and prices through the API ([below](#items-voids-and-older-receipts)).
4. Optional: upload a logo with `PUT /api/v1/settings/logo`. Set up Google Sheets ([GOOGLE-SHEETS.md](docs/GOOGLE-SHEETS.md)) and the Mixcase font ([FONTS.md](docs/FONTS.md)).

There is no admin account to create.

## Items, voids and older receipts

Phase 1 is one page: the receipt maker. It has no screens for the price list, the receipt history (that is the Google Sheet) or voiding older receipts. Until the client asks for such screens, do these on the front-desk PC in PowerShell, with the API running:

```powershell
$api = "http://127.0.0.1:4000/api/v1"
$h = @{ "x-csrf-protection" = "1" }

# Price list (staff only pick from it; they never type prices)
Invoke-RestMethod "$api/catalogue?includeInactive=true"
Invoke-RestMethod "$api/catalogue" -Method Post -Headers $h -ContentType "application/json" -Body '{"name":"Monthly membership","price":"1500"}'
Invoke-RestMethod "$api/catalogue/<item id>" -Method Patch -Headers $h -ContentType "application/json" -Body '{"price":"1600"}'
Invoke-RestMethod "$api/catalogue/<item id>" -Method Patch -Headers $h -ContentType "application/json" -Body '{"active":false}'   # retire

# An older receipt: find it, download its PDF again, or void it
(Invoke-RestMethod "$api/receipts?q=BNB/26-27/00012").data
Invoke-WebRequest "$api/receipts/<receipt id>/pdf?format=thermal" -OutFile receipt.pdf -UseBasicParsing   # or format=a4
Invoke-RestMethod "$api/receipts/<receipt id>/void" -Method Post -Headers $h -ContentType "application/json" -Body '{"reason":"Entered twice"}'
```

To correct an older receipt (void it and issue a corrected one), open `http://localhost:3000/?reissue=<receipt id>`. The receipt maker offers the same link right after a save.

Price changes apply to new receipts only. A change while a receipt is being confirmed is caught: the dialog shows the old and new total and asks again.

**Temporary test items.** Items whose names start with `TEST - ` carry dummy prices, for trying the app before the real price list exists. While any of them is active, the API refuses every new receipt and every reissue (`409`, "Receipts cannot be saved yet: …"), whichever items the receipt uses; quotes, PDFs and the history still work. To start real billing, add the real items and prices, then retire each `TEST - ` item with `{"active":false}` as above. The check is in `src/receipts/receipts.service.ts` (`refuseWhileTemporaryItems`).

## Running

```bash
npm run start:dev    # watch mode
npm run start:prod   # node dist/main.js (after npm run build)
```

Health check: `GET /api/v1/health` returns `200 {"status":"ok","database":"up","schema":"ready"}`, or `503` when the database is unreachable or its migrations are not applied ([DEPLOYMENT.md §9](docs/DEPLOYMENT.md#9-health-checks-and-logging)).

## Checks

```bash
npm run typecheck
npm run lint         # oxlint, type-aware
npm test             # unit tests: calculator, numbering, validators
npm run test:e2e     # API + database tests on a temporary local PostgreSQL
```

- `test:e2e` starts a private UTF8 PostgreSQL on port 55432, applies the real migrations, runs the tests, and then deletes the database. Google is simulated; nothing is sent to Google.
- It refuses to migrate any host other than localhost, so it never touches Neon.
- `npm run db:check` checks a database before migrating: it must be UTF8 and hold no tables outside `gym_billing`. `db:migrate:deploy` runs it first.

## API

Requests that change data (`POST`, `PUT`, `PATCH`, `DELETE`) must send the header `x-csrf-protection: 1`. Bodies are JSON (at most 64 KB), except the logo upload.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | Database reachable and fully migrated (503 lists the migrations not applied). Not rate-limited. |
| GET | `/settings` | 404 until configured |
| PUT | `/settings` | Business name, address, phone, receipt prefix (1-4 of A-Z 0-9), footer, GST mode. The web app has no screen for this: the BAR N BOX details are fixed. GST can be switched on only when every active item has a SAC code. |
| PUT | `/settings/logo` | Body is the image file itself: `Content-Type: image/png` or `image/jpeg`, at most 200 KB and 2000 × 2000 px. At most 10 uploads an hour. |
| DELETE | `/settings/logo` | New receipts are printed without a logo. Existing receipts keep theirs. |
| GET | `/logos/:sha256` | The logo image. Cacheable forever, because a hash's content never changes. |
| GET | `/catalogue` | Active items; `?includeInactive=true` returns all of them |
| POST | `/catalogue` | `{name, price, description?, gstRate?, sacCode?, active?}` |
| PATCH | `/catalogue/:id` | Partial update. Items are deactivated, never deleted. |
| POST | `/receipts/quote` | Everything the preview shows (totals, lines, business details) and its `quoteHash`; saves nothing |
| POST | `/receipts` | Issue a receipt. Requires the `Idempotency-Key` header (8-100 of `A-Z a-z 0-9 _ -`) and the confirmed quote's `quoteHash`. If the totals no longer match it, returns 409 with the new `quote` and saves nothing. |
| GET | `/receipts` | Query: `from` and `to` (YYYY-MM-DD, IST), `q` (number, name, phone or member ID), `status`, `page`, `pageSize`. Each row has `sheetStatus` (see [Google Sheets](docs/GOOGLE-SHEETS.md)). |
| GET | `/receipts/:id` | Full receipt with its lines, its `sheetSync` queue row and `sheetStatus` |
| GET | `/receipts/:id/pdf` | `?format=thermal` (the default: 80 mm wide, cut to the content) or `a4` |
| POST | `/receipts/:id/void` | `{reason}`. Returns 409 if the receipt is already void. |
| POST | `/receipts/:id/reissue` | The create body plus `reason`. Voids the original and issues the corrected receipt in one transaction. `Idempotency-Key` is required. |
| GET | `/fonts` | `{mixcaseInstalled, fonts}`: the receipt fonts |
| GET | `/fonts/:key` | A receipt font file (`mixcase`, `noto-sans`, `noto-sans-tamil`, `noto-sans-malayalam`), for the browser preview |
| GET | `/sheets/status` | Google Sheets: `state` (`not_configured`, `not_verified`, `connected`, `pending`, `google_unavailable`, `failed`), counts of pending, synced and failed receipts, last error, last copy time. 503 when the database is unreachable or not set up. |
| POST | `/sheets/retry` | Re-queues failed receipts and retries waiting ones now |

- **Money** is sent and returned as decimal strings (`"1500.00"`). The browser never sends prices or totals, only item IDs and quantities, a discount, the payment method and the amount received. A receipt's subtotal is at most ₹1,00,00,000.
- **Text** that the receipt fonts cannot print (emoji, Chinese, …) is refused with 400 naming the characters. ₹, accented Latin, Tamil and Malayalam print ([FONTS.md](docs/FONTS.md)).
- **Text fields** (member, items, settings, void reasons) are also refused with 400 when they are blank, or contain control characters or the Unicode direction overrides that make text read backwards. Notes, descriptions, the address and the footer may contain line breaks; one-line fields may not.
- **Totals** are computed by the server. Each receipt keeps copies of its items, prices, tax and business details, so later catalogue or settings changes never alter it.
- **Receipt numbers** look like `PREFIX/YY-YY/NNNNN`, for example `BNB/26-27/00001`.
  - Numbering runs per prefix and per Indian financial year (April-March, Asia/Kolkata).
  - The counter is updated in the same transaction as the receipt, so numbers have no gaps and never repeat under concurrent requests.
  - Previews never use up a number. A voided receipt keeps its number.
- **Retries:** repeating a create or reissue with the same `Idempotency-Key` and body returns the original receipt. This makes double clicks and network retries safe. The same key with a different body returns 422.

## Security in Phase 1

Phase 1 has **no authentication or authorisation**. What remains in place:

- **Input validation:** whitelisted DTOs reject unknown fields. Money, rates, dates, phone numbers and GSTIN are validated, and business rules are checked on the server.
- **Database safety:** SQL goes through Prisma with parameters. The one raw query uses tagged-template parameters. The CHECK constraints and immutability trigger described above are enforced by the database itself.
- **Cross-site protection:**
  - CORS allows only `CORS_ORIGINS`.
  - Every request that changes data needs `x-csrf-protection: 1`, and any `Origin` it sends must be allowed.
  - Together these stop another website, open in the front-desk browser, from posting to the API.
  - This is **not** access control: a script or tool that reaches the API directly can still call it.
- **Rate limit:** 300 requests per minute per client IP across all routes, with `/health` exempt. Counters are kept in memory, so run a single instance.
- **Request size limits:**
  - JSON: 64 KB.
  - Logo: 200 KB.
  - PNG: at most 2000 × 2000 px, so a small file cannot expand into a huge bitmap.
  - Form-encoded bodies are not accepted.
- **Headers and responses:**
  - Helmet security headers are sent.
  - API responses carry `Cache-Control: no-store`.
  - Error responses never contain stack traces or SQL.
- **Logging:** issues, reissues and voids are logged with receipt number and client IP. Unexpected errors are logged as the route, the error type and code, and the app code where it failed. Their message is not logged, because database errors quote the data that failed. Member details and void reasons are not logged.
- **Secrets** stay in `.env` (gitignored) or the host's environment. The web app never holds database credentials.
- **Least privilege:** use the restricted database role in [DEPLOYMENT.md §7](docs/DEPLOYMENT.md#7-least-privilege-database-role) for the running API.
