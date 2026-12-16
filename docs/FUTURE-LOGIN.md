# Adding login later (not part of Phase 1)

Phase 1 deliberately has **no** login, sessions or roles: the client has not yet confirmed that they need them. This page lists what a later phase would add. **None of it is implemented.**

The receipt code is already structured so that login can be added without rewriting it:

- All routes pass through global guards registered in `src/app.module.ts`. Today those are the rate limiter and the CSRF-header check; an auth guard would be one more.
- Receipt, catalogue and settings services know nothing about the caller. The controllers pass in only the client IP, used for logs.
- Receipts already keep copies of every detail they print, so adding an issuer identity is just one more column.

## 1. Admin login

- **Database:** one additive migration that creates an `admins` table with a unique username and an Argon2id password hash. No public registration.
- **First admin:** created by a one-off command-line script that prompts for the password with hidden input. Credentials are never hard-coded and never passed as arguments.
- **API:** `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, and `POST /auth/password` for password changes.
- **Abuse protection:** a strict rate limit on login (for example 5 per minute per IP), and the same response for an unknown user and a wrong password.
- **Web app:** a `/login` page. The app shell checks `/auth/me` and sends signed-out users to `/login`.

## 2. Protected APIs

- Register an `AuthGuard` as an `APP_GUARD` next to the existing guards, so every route needs a valid session by default.
- Exempt only the routes that must stay open, via a `@Public()` decorator: `/health` and `/auth/login`. `/logos/:sha256` may stay public, because logos are not sensitive.
- **Record who did what.** Add nullable `issued_by_id` and `voided_by_id` columns to `receipts`, referencing `admins`. They must be nullable because Phase 1 receipts have no user. In the same migration:
  - add `voided_by_id` to the list of columns the immutability trigger allows to change when a receipt is voided;
  - pass the signed-in user's id into `ReceiptsService.issue`/`void`, in place of (or alongside) the client IP.
- Update the e2e tests: every route returns 401 without a session; the existing receipt tests run with a signed-in client.

## 3. Session management

**Recommended design:**

- A short-lived access token (about 15 minutes) and a refresh token, both in **HttpOnly** cookies:
  - `SameSite=Strict`
  - `Secure` in production
  - host-only
  - limited by path
- Only a hash of the refresh token is stored, in an `admin_sessions` table.
- The refresh token is rotated on every use; reusing an old one revokes the whole session.
- Sessions expire when idle and after an absolute maximum lifetime.
- Logout and password change revoke sessions immediately: the guard checks the session row on every request.

**What this changes elsewhere:**

- **Deployment:** the web app and the API must then be on the **same site** (for example `app.example.com` and `api.example.com`), or behind one host via a reverse proxy, so the browser sends the cookies. CORS needs `credentials: true`.
- **Web app:** the API client sends `credentials: 'include'`. On a 401 it refreshes once and retries, and goes to `/login` if that fails.
- **CSRF:** the existing `x-csrf-protection` header check stays and becomes part of cookie protection.

## 4. Role-based access (only if the client needs it)

- Add a `role` column to `admins` (for example `FRONT_DESK`, `MANAGER`) and a `@Roles(...)` decorator checked by a `RolesGuard`.
- Typical split (to be confirmed with the client):
  - **Front desk:** create, preview, save, print, share, and view history.
  - **Manager:** everything above, plus void and reissue, catalogue, settings and logo.
- In the web app, hide the actions a role cannot use. The API still enforces the rule.

## Client decisions needed first

1. Is login needed at all, or is the network-level protection in [DEPLOYMENT.md §1](DEPLOYMENT.md#1-access-control-decide-before-production) enough?
2. How many staff accounts are needed, and do they need different roles?
3. Should receipts show who issued them?
4. Does anyone need to reach the system from outside the gym's network?
