# Google Sheets receipt history

Every saved receipt is copied to one Google Sheet: one row per receipt. The sheet is the
gym's receipt history. The database stays the record: if Google is down, slow or
misconfigured, receipts still save, print and share; they wait and are copied later.

**Status today:** built and tested against a simulated Google API (see "Tests" below).
It has **not** run against a real Google Sheet, because no Google credentials exist yet.
Until the steps below are done, the header shows **"Sheets: not set up"** and receipts
queue up. They are all copied once the sheet is configured.

## What the sheet contains

Row 1 is written automatically when column A is empty:

| Receipt Number | Date | Time | Member Name | Member ID | Membership Type | Membership Validity | Items Summary | Subtotal | Discount | Total | Payment Method | Amount Received | Change | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| BNB/26-27/00001 | 2026-12-15 | 19:41 | Arjun Menon | BNB-0042 | Monthly | 2027-01-14 | Monthly membership x2 | 3400 | 200 | 3200 | Cash | 3500 | 300 | ISSUED |

- Dates are `YYYY-MM-DD` and times are 24-hour, both India time. Amounts are numbers, so the sheet can total them.
- Text is written as-is (`RAW`): a member name starting with `=` stays text and never runs as a formula.
- A voided receipt keeps its row; its **Status** changes to `VOID`. A correction adds a new row for the new receipt.
- There is no PDF link column. Adding one would mean uploading PDFs to Google Drive, which this phase does not do and the client has not asked for.

## How the copy works

- Saving a receipt also queues it (the `sheet_sync` table, in the same database transaction). Nothing is sent to Google before the receipt is committed.
- The API sends queued receipts right after each save and checks the queue every 60 seconds.
- A receipt's row is found by its receipt number in column A. Retries and voids **update** that row; they never add a second one.
- Status per receipt: `PENDING` (waiting), `SYNCED`, or `FAILED`.
  - The API returns it as `sheetStatus` on every receipt in `GET /receipts` and on `GET /receipts/:id`: `SYNCED`, `PENDING`, `FAILED`, or `NOT_CONFIGURED` for a copy not yet made while Sheets is not set up (instead of a misleading `PENDING`), or `null` for a receipt saved before Sheets sync existed. The Recent receipts list shows it as a badge on each row.
  - Temporary problems (no internet, Google errors, rate limits): it stays `PENDING` and retries after 30 s, 1 min, 2 min, … up to once an hour, for as long as it takes.
  - Problems that need a person (wrong sheet ID, sheet not shared with the service account, revoked key, missing tab): `FAILED` with the reason.
- The header chip shows the state. Hover it for details or the last error.
  - **not set up**: no Google settings on the server (or they are wrong: the reason is shown).
  - **not yet tested**: set up, but no receipt has reached the sheet yet, so the connection is not confirmed.
  - **up to date**: everything is in the sheet (with the time of the last copy).
  - **N waiting**: copies due within a minute.
  - **Google unavailable, N waiting**: a copy failed for a temporary reason and is retried on its own.
  - **N failed**: needs a person (see above).
  - **status unavailable**: the API could not read the queue (database unreachable or not set up). Receipts cannot be saved then either; the page says why. **Retry** re-queues failed receipts (after fixing the cause) and retries waiting ones now. Each saved receipt also shows its own status.
- The copy is one-way. Edits made in the sheet are not read back, and a receipt's row is overwritten if that receipt syncs again (for example when it is voided). Sorting and filtering the sheet is fine. Do not edit column A or rename the tab.

## Setup (the client's Google account)

A **service account** is a robot Google account that belongs to the client's Google Cloud project. The API uses its key to write to this one sheet. No staff member's Google password is stored anywhere, and the robot can open only the sheets shared with it.

1. **Google Cloud project.** Signed in as the account that should own this (ideally the gym's business account), open <https://console.cloud.google.com/>, create a project (e.g. "BAR N BOX receipts"), and enable the **Google Sheets API** for it.
2. **Service account.** *IAM & Admin → Service Accounts → Create service account.* Give it a name such as `receipts-sync`. It needs **no** project roles. Note its e-mail address (`receipts-sync@<project>.iam.gserviceaccount.com`).
3. **Key.** Open the service account → *Keys → Add key → Create new key → JSON*. A `.json` file downloads.
   - Put it on the front-desk PC **outside** the project folder, e.g. `C:\bnb-secrets\sheets-service-account.json`, readable only by the Windows user that runs the API.
   - Never commit it, e-mail it, paste it into a chat, or put it in the Next.js app.
   - Google Workspace accounts may block key creation (policy `iam.disableServiceAccountKeyCreation`); the Workspace admin has to allow it for this project.
4. **Sheet.** Create a Google Sheet (e.g. "BAR N BOX receipts") with a tab named **`Receipts`**. Click **Share**, add the service account's e-mail as **Editor**, and untick "Notify people".
5. **Sheet ID.** It is the long part of the sheet's URL: `https://docs.google.com/spreadsheets/d/<THIS PART>/edit`.
6. **Configure the API** in `backend/.env`:

   ```env
   GOOGLE_SHEETS_ID=<sheet id>
   GOOGLE_SHEETS_TAB=Receipts
   GOOGLE_SERVICE_ACCOUNT_KEY_FILE=C:\bnb-secrets\sheets-service-account.json
   ```

   Restart the API. The header chip should change from "not set up" to "not yet tested", then to "up to date" once a receipt has been copied (or "N waiting" while it copies receipts saved earlier).
7. **Check:** save a test receipt; its row should appear within a few seconds. Void it and check that its Status becomes `VOID`.

If the key ever leaks: delete it under *Service account → Keys*, create a new one, and replace the file.

## Information needed from the client

- Which Google account owns the project and the sheet (a business account, not a staff member's personal one).
- Who else should be able to open the sheet. Share it with them as Viewer: staff should not edit it.
- Whether the column list above is final, and whether a PDF link column is wanted (see above).
- Whether receipts saved before the sheet existed must be in it. They are: everything queued since installation is copied once the sheet is configured.
- Someone on the client side who can create the project and key (steps 1–3), or a screen-share session to do it together. **Do not send the key file to the developer.**

## Tests

`test/sheets.e2e-spec.ts` runs the real sync code against a simulated Google API (token endpoint checks the signed request; the values API keeps rows in memory). The tests cover:

1. Sync succeeds: a saved receipt becomes one row under the header row.
2. Google unreachable: receipts still save and wait as `PENDING` with the error.
3. Google back: the waiting receipts are copied.
4. The same receipt synced again and again keeps exactly one row.
5. Row already exists (an append landed but its reply was lost): the row is found and updated, with no duplicate.
6. Invalid credentials: receipts are marked `FAILED` and kept; after the fix, Retry copies them.
7. Rate limited (429): it backs off and retries, with no duplicate rows.

In addition: a receipt voided while its first copy is being written ends with Status `VOID`, and a broken key file is reported without echoing its contents. In every case the receipt in PostgreSQL stays intact.
