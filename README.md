# AvodahLoans — loan search & comparison site

```
frontend/   React 19 + Vite + Tailwind CSS v4 + React Router, GSAP + Lenis
backend/    Node + Express + PostgreSQL (Drizzle ORM) API: lenders, offer matching, OTP login, dashboard data, lead forms
```

```bash
npm run install:all   # installs both
npm --prefix backend run seed   # loads the sample lender catalogue (tables must already exist). Insert-only: adds missing lenders, never changes lenders edited in the CRM.
npm run dev:backend   # API on http://localhost:4000   (terminal 1) — no SMS provider yet: set OTP_DEMO=true in backend/.env to log in locally
npm run dev:frontend  # site on http://localhost:5173  (terminal 2) — /api is proxied to the backend
npm run build         # builds frontend/dist
```

Backend config lives in `backend/.env` (copy from `backend/.env.example`): `DATABASE_URL` (PostgreSQL connection string — hosted databases need `?sslmode=require`), `PORT`, `CORS_ORIGIN`, `OTP_DEMO`, `TURNSTILE_SECRET_KEY`, `TRUST_PROXY`.

<!-- HISTORICAL — previous behaviour (A1, before the OTP_DEMO_CONTACTS allowlist). Kept for reference only; NOT the current behaviour:
**Demo login (`OTP_DEMO=true`) works only with a local database** — any 6 digits open any account, so the server refuses to start with it unless `NODE_ENV=development` and `DATABASE_URL` points at `localhost`, `127.0.0.1` or `::1`. Remote databases, including Neon development branches, are refused; set `OTP_DEMO=false` to use them. Never put production database credentials in a local `.env` with demo login on: a `localhost` tunnel to a remote database passes the host check.
END OF HISTORICAL TEXT -->

**Demo login (`OTP_DEMO=true`)** — any 6 digits log in and the code is shown on screen. It needs `NODE_ENV=development` (otherwise the server refuses to start), and what it covers depends on the database (`backend/src/lib/demo.js`):
- **Local database** (`DATABASE_URL` host `localhost`, `127.0.0.1` or `::1`): unchanged — demo login works for **every** phone number and email, and codes are also printed to the server log.
- **Any other database:** demo login works **only for the internal test contacts listed in `OTP_DEMO_CONTACTS`**. Those contacts get the code on screen and can log in with any 6 digits; **everyone else** gets no code and must enter the real one (which can't be delivered yet) — arbitrary digits are refused. Codes are never written to the log in this mode.
- **`OTP_DEMO_CONTACTS`:** comma-separated 10-digit mobile numbers (starting 6–9, no `+91` or spaces inside) and/or email addresses, e.g. `<test mobile>,<test email>`. Each entry is normalised the way login normalises it (surrounding spaces trimmed, email lower-cased) and matched **exactly** — no partial or similar-looking matches.
- **Startup refusal:** with a non-local database, a missing or empty `OTP_DEMO_CONTACTS`, or **any** invalid entry, stops the server before it connects. The message never prints the list or the database address; a valid list prints only how many contacts it has.
- Use test accounts with no real customer data: anyone who knows an allowlisted number can log in as it. Never put production database credentials in a local `.env` with demo login on — a `localhost` tunnel to a remote database counts as local and gets demo login for everyone.

### Database (PostgreSQL + Drizzle)
- Tables are defined in `backend/src/db/schema.js`: lenders, users, otps, sessions, activities, applications, leads. Free-form data (profile, activity lists, offer details, lender products) is stored as JSONB.
- The server does **not** migrate on start: the database is shared with the CRM, whose repo owns the schema. `npm --prefix backend run db:migrate` applies this repo's migrations only when run on purpose (check with the CRM owner before running it against the shared database). The seed script no longer creates tables either: run migrations first on a fresh database.
- `npm --prefix backend run db:studio` opens Drizzle Studio to browse the data.
- Expired OTPs and sessions are deleted every 30 minutes (PostgreSQL has no TTL indexes).

### Tests (`backend/test/`)
`npm --prefix backend test` runs everything: unit tests, API validation, security, browser (page and form) checks and the website ↔ CRM integration checks. Narrower: `test:unit`, `test:api`, `test:e2e`, `test:integration`.
- Each test file starts its own **throwaway in-memory PostgreSQL** (PGlite) with the CRM's migrations and the demo lenders, plus the website API (and the CRM API where needed) on free ports. `backend/.env` is never loaded, so tests never touch Neon.
- Needs the CRM repo next to this one (`../CRM`, or set `CRM_DIR`) because it owns the shared schema, Google Chrome for browser checks (`CHROME_PATH`), and internet for Cloudflare's test captcha (`TEST_CAPTCHA=off` to run offline).
- Checks for issues that are still open are marked TODO with their audit issue ID: they run and report, but don't fail the run until fixed.

## API (`backend/src/routes/`)
| Method & path | What it does |
|---|---|
| `GET /api/loan-types`, `/api/employment-types` | Product + employment lists |
| `GET /api/lenders?kind=&type=` | Lender directory |
| `GET /api/lenders/:id` | One lender + prev/next, eligibility, documents |
| `GET /api/offers?type=&amount=&tenure=&income=` | Matched offers with EMI + eligibility (FOIR 50%) |
| `POST /api/emi` | EMI, total payment, total interest |
| `POST /api/auth/otp`, `/api/auth/verify` | Mobile OTP login → bearer token (`OTP_DEMO=true` under `npm run dev` accepts any 6 digits) |
| `GET /api/auth/me`, `POST /api/auth/logout` | Session |
| `GET /api/me/activity`, `POST /api/me/activity/:list`, `DELETE /api/me/activity/:list?key=`, `DELETE /api/me/activity`, `POST /api/me/activity/merge`, `PATCH /api/me/profile` | Dashboard data (login required): add one item, remove one search/saved offer, clear the activity lists, merge browser activity (idempotent). `PUT /api/me/activity` (replace whole lists) still exists but the website does not use it |
| `POST/GET /api/applications` | Apply to an offer / list my applications |
| `GET/POST /api/me/documents`, `GET/DELETE /api/me/documents/:id` | My uploaded documents (PDF/JPG/PNG ≤ 5 MB). Stored in the CRM’s `documents` table for staff review |
| `POST /api/leads/callback`, `/api/leads/credit-report` | Public lead forms |

A known `/api` path called with a method it doesn't support gets **405** with an `Allow` header (e.g. `GET /api/auth/otp` → `Allow: POST`; `HEAD` is listed wherever `GET` is, `OPTIONS` is not — CORS answers every preflight with 204); unknown paths get 404. The allowed methods come from the registered routes (`allowedMethods` in `backend/src/lib/http.js`), which reads Express 5 router internals (`router.stack`, `layer.match`, `route._methods()`); `src/lib/http.test.js` is the compatibility test that fails if an Express/router upgrade changes them, and if the lookup ever fails the API answers 404 instead.

The frontend client for all of these is `frontend/src/lib/api.js`. The pages still use the local `lib/` modules; switch them to `api.*` calls page by page.

## Pages
| Route | What it does |
|---|---|
| `/` | Home: hero search widget (7 loan types), stats, loan products, lender strip, how-it-works, EMI calculator, FAQ |
| `/search?type=home` | Step flow: loan type → employment type → details (amount, tenure, pincode, annual income) |
| `/offers?...` | Matching animation, then lender offers: sort, filter sheet (rate of interest / lender type / lenders), save, compare (up to 3), show details, apply |
| `/dashboard` | Logged-in dashboard: overview tiles, applications + status, saved offers, search history, requests, profile |
| `/lenders` | Directory of all lenders, filterable by PVT Bank / PSU Bank / HFC / NBFC |
| `/lenders/:id` | One page per lender: rates per loan type, EMI estimate, rate card, eligibility, documents, previous/next lender |
| `/login` | Mobile + OTP login (any 6 digits only in development demo mode; codes are not delivered yet — see "Before launch") |
| `/emi-calculator` | EMI calculator + formula |
| `/credit-score` | Interactive score gauge + free report request form |
| `/support` | Searchable help centre, contact options, callback form |

Every step lives in the URL, so the browser back button and shared links work.

## Where things live
- `frontend/src/lib/loans.js` – loan types, employment types, **lender catalogue and offer matching** (`getOffers`)
- `frontend/src/lib/content.js` – marketing copy, FAQs, testimonials, contact details
- `frontend/src/lib/auth.jsx` – the customer session: after the backend OTP login (`/api/auth/verify`) it keeps the backend-issued token (stored by `lib/api.js`, sent as `Authorization: Bearer`), checks it with `/api/auth/me` on page load and logs out on a 401. Codes are not delivered yet (see "Before launch"); the only tokenless session is the offline demo login under `npm run dev`
- `frontend/src/lib/activity.js` – per-user activity log behind the dashboard (stored in this browser; replace with API)
- `frontend/src/lib/motion.js` – GSAP + Lenis setup; `src/lib/emi.js` – EMI maths
- `frontend/src/pages/` – one file per route; `src/components/` – shared sections

## Browser data migration
Since Phase 3.2 a logged-in customer's dashboard data (searches, saved offers, comparisons, request history, profile, applications) lives on the server and is held only in memory in the browser, and logout clears it. The login token and basic account details (name, phone and email) are stored in browser storage until logout (`avodah.token`, `avodah.session` in `localStorage`); they are not protected from JavaScript running on the site. Moving the token to an HttpOnly cookie is a separate future security phase. Guests' activity stays in the browser (`avodah.activity.guest`) and is merged into their account once at login (the server merge is idempotent; the browser copy is removed only after the server confirms). The offline development demo keeps its data in `avodah.activity.demo`.

Older versions kept each customer's copy in `avodah.activity.<phone or email>`. Transition, per browser:
- The first time this version runs in a browser it records a start date (`avodah.legacyMigrationStart`).
- For 30 days, a customer who logs in there has their own old copy merged into their account, then removed; other customers' copies are left alone.
- After 30 days, the next time the site is opened in that browser, every remaining `avodah.activity.<phone or email>` copy is deleted, merged or not.
- Never touched: guest activity, the demo data, the login session, and anything on the server (applications, profile, account, leads, documents).
- Limitation: the cleanup only runs when the site is opened in that browser; a device that never opens it again keeps its old copies.

## Customer sessions
- A website login lasts **7 days without use** and **30 days at most** from the moment of login, however often it is used. Each use moves the expiry to whichever comes first (written at most once an hour).
- **Log out** ends only this device. **Dashboard → Personal details → Devices → Log out of all devices** (`POST /api/auth/logout-all`) ends every website session of that customer; CRM staff sessions are never touched.
- A device whose session has ended (expired, or logged out everywhere from another device) drops its token and shows the logged-out state on its next API request (any 401).
- Sessions created before this policy (30-day expiry) stay valid until that expiry — never beyond 30 days from login — and move to the 7-day rule on their first use. No data change or migration is needed.
- The login token is still kept in browser storage; moving it to an httpOnly cookie is planned as a separate security phase.
- After login the site only follows a `next` that is a path on this site (starts with `/`, not `//` or `/\`, no control characters, not `/login`); anything else goes to `/dashboard`. A customer who is already logged in and opens `/login` is sent to that same destination.

## Names
- The website (Login form, every customer form and the API) accepts names made of Unicode letters plus combining marks, so Devanagari and Tamil names work; digits and other symbols are refused, and the Login field drops them as you type.
- **Known CRM limitation (for the deferred CRM audit):** the CRM's own name rule (`CRM/backend/src/lib/validate.js`, `personName`) allows letters only (`\p{L}`), without combining marks, so it rejects most Devanagari/Tamil names. A name the website saves is stored and shown in the CRM, but the CRM API refuses that same name when staff create or save a record with it, until the CRM rule also allows `\p{M}`. Website and CRM name validation are therefore **not** yet the same.

## Request status (Dashboard → Requests)
- A logged-in customer sees their callback and credit-report requests with the status CRM staff set, newest 50 first (`requests` in `GET /api/me/activity`): `new` → New request, `contacted` → Contacted, `interested` → Interested, `docs_pending` → Documents pending, `qualified` → Qualified, `converted` → Converted, `lost` → Request closed. A status the CRM adds later shows as **In progress**.
- Only leads linked to that account (`leads.user_id`) are shown — never matched by phone number. Leads deleted in the CRM and leads CRM staff added themselves (`kind = 'crm'`) are not shown. The API returns only reference, kind, name, status and date: never the phone, email, details (PAN, consent), owner, lost reason or notes.
- **Clear activity** clears searches, saved offers and comparisons only; requests stay, with their status.
- **Guest limitation:** a request sent while logged out has no `user_id`, so it never appears on a dashboard, even after the customer logs in with the same number. It still reaches the CRM as a lead.
- **CRM-column dependency:** `ref`, `status` and `deleted_at` are added to `leads` by the CRM's migrations, so the website reads them null-safely (`to_jsonb(leads) ->> …`; a missing status counts as `new`). If the CRM renames them, statuses would show as New request and deleted leads would no longer be hidden — the F10 tests in `backend/test/phase3-crm.test.js` cover the current columns.

## Deployment & Releases

### Architecture
- Two **Render** services, both deployed from the `main` branch of this GitHub repo:
  - **Frontend** — static site built from `frontend/` (Vite). Auto-deploy: **On Commit** (verified).
  - **Backend** — Node web service for the Express API in `backend/`. Auto-deploy: **On Commit** (verified).
- The PostgreSQL database is **shared with the CRM**, whose repo owns the schema (see "Database migrations" below).
- In production the frontend calls the API at `VITE_API_URL` (`frontend/src/lib/api.js`); the `/api` proxy in `vite.config.js` is for local development only.

### Branches and deploys
- Work on a `fix/**` (or feature) branch → open a pull request into `main` → merge. **Merging into `main` releases both services**: each redeploys automatically on that commit.
- `main` is protected by a GitHub ruleset: pull requests only, the **Lint, build and unit tests** check must pass, the branch must be up to date, no force-pushes or deletion. Never push work straight to `main`.

### Deployment order
The frontend and backend are separate Render services and can go live at different times, so a release is briefly a mix of old and new code. Keep API changes **backward-compatible** across one release (add fields or endpoints before the frontend uses them; remove old ones only in a later release).
- Both services auto-deploy from `main` (On Commit, verified), so every merge starts both deploys, and the frontend (a static build) usually finishes first. Merge only changes where the new frontend still works with the old API.
- When the frontend needs a new API: merge the backend change in its own, earlier pull request, wait for its deploy and check `/api/health` and that the current frontend still works, then merge the frontend change. Never deploy anything that is not on `main`.

### Render service settings
Settings checked by hand in the Render dashboard; "not recorded" means not yet checked — read it there and fill it in. The scripts behind the commands: frontend `npm run build` (`vite build`, output in `frontend/dist`); backend `npm run start` (`node --env-file-if-exists=.env src/server.js`).

| Setting | Frontend (static site) | Backend (web service) |
| --- | --- | --- |
| Repository / branch | `suchipandey9264/avodah-loans` / `main` | `suchipandey9264/avodah-loans` / `main` |
| Auto-deploy | On Commit | On Commit |
| Root directory | `frontend/` | `backend/` |
| Build command | `npm install && npm run build` | `npm install` |
| Publish directory / start command | publish `dist` | start `npm run start` |
| Pre-deploy command | — (static site) | none |
| Node.js version | not recorded | not recorded |

- **Node.js 22.13 or newer; Node 24 recommended** (CI uses 24). Vite 8 needs 22.12+, ESLint 22.13+, and the backend scripts' `--env-file-if-exists` 22.9+. The repo does not pin a version, so set it on Render.
- **SPA rewrite:** the site uses client-side routes (`/offers`, `/dashboard`, …), so the frontend static site needs a rewrite rule **`/*` → `/index.html`**, or opening such a page directly returns 404. *Its configuration on Render is not recorded/verified.*

### Frontend security headers (Render static site) — proposed, not yet applied
The API sets its own security headers (`backend/src/server.js`); the website's pages come from the static site, which sends none from this repo. Set them in **Render Dashboard → the frontend static site → Settings → Headers**, path `/*`. (Render does not read a `_headers` file; a `render.yaml` Blueprint is not used here.)

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data: blob:; connect-src 'self' <API origin>; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Strict-Transport-Security` | `max-age=31536000` |

- **`<API origin>`:** the frontend calls `VITE_API_URL + "/api"` (`frontend/src/lib/api.js`), so `connect-src` needs the **origin** of the production `VITE_API_URL` (scheme + host, e.g. `https://api.example.com`). If `VITE_API_URL` is empty the API is same-origin and `'self'` covers it.
- **Why these sources:** the code loads only Google Fonts, the Cloudflare Turnstile script/iframe and the API from outside; lender logos may be any `https://` URL set in the CRM (`img-src https:`); viewed documents open as `blob:` URLs.
- **This policy is not verified.** Try it first on a Render preview, ideally as `Content-Security-Policy-Report-Only` (same value; the browser console reports what would be blocked), and enforce it only when nothing needed is blocked. Check: the captcha loads and verifies (login, callback, credit report); Google Fonts load; GSAP animations and scroll effects run; lender logos from `https://` URLs show; PDF and image documents open from the dashboard (`blob:` and the browser's PDF viewer — `object-src 'none'` is the directive to watch); API requests succeed.
- **Open questions:** whether Turnstile needs `connect-src https://challenges.cloudflare.com` or inline styles (`style-src`), and whether the PDF viewer works under `object-src 'none'`. If something is blocked, widen only that directive with the exact origin the console names — never add `'unsafe-eval'`, `*` or broad script sources.

### Rate limits — current storage limitation
All six rate limiters (`backend/src/lib/limits.js`) keep their counters **in memory, each in its own store**:

| Limiter | Limit | Counted per | Protects |
| --- | --- | --- | --- |
| `apiLimiter` | 300 per 15 minutes | IP | every `/api` request |
| `otpIpLimiter` | 5 per 10 minutes | IP | `POST /api/auth/otp` |
| `otpContactLimiter` | 3 per 10 minutes | phone number / email (codes actually sent) | `POST /api/auth/otp` |
| `otpDailyLimiter` | 10 per 24 hours | phone number / email (codes actually sent) | `POST /api/auth/otp` |
| `verifyLimiter` | 10 per 10 minutes | IP | `POST /api/auth/verify` |
| `leadLimiter` | 5 per 60 minutes | IP | `POST /api/leads/callback`, `POST /api/leads/credit-report` |

- **Counters reset** whenever the backend restarts or redeploys — including every auto-deploy from `main`.
- **Several instances = several counters:** each backend instance counts on its own, so with N instances the effective limits can be up to N times higher.
- **Until shared storage exists:** run production with **one backend instance**; don't enable multiple instances or autoscaling without revisiting this. The actual Render instance setting is **not verified** — check it in the dashboard.
- **Separate protections, not a replacement:** the database also enforces 5 tries per OTP code (with expiry), one open lead per phone number, and the document limits (30 live, 20 uploads a day). These still hold across restarts and instances, but they do not stand in for the per-IP and per-contact limits above.
- **When to move to shared storage:** before running more than one backend instance, and before production SMS/email delivery of OTP codes is enabled. Move only the five sensitive limiters (`otpIpLimiter`, `otpContactLimiter`, `otpDailyLimiter`, `verifyLimiter`, `leadLimiter`); keep `apiLimiter` in memory unless a load assessment says otherwise. No shared store exists yet (a Redis-compatible service would be new infrastructure; a PostgreSQL table would be a schema change owned by the CRM repo).
- **Requirements for the shared store:** a separate key prefix per limiter (`otpContactLimiter` and `otpDailyLimiter` use the same keys); `increment`, `decrement`, `resetKey` and expiry; the same windows, thresholds, key generation and middleware order (`/auth/otp`: IP limit → captcha → per-contact limits); and the attempt refunds for qualifying failed requests (the OTP per-contact limits refund the attempt when no code was sent — status 400 or above; the lead limit when nothing was saved — 500 or above).
- **If the shared store fails:** the five sensitive limiters must fail closed — refuse the request rather than skip the limit (express-rate-limit's default, `passOnStoreError: false`).

### Environment variables (names only — values live in Render, never in git)
- **Backend:** `DATABASE_URL`, `NODE_ENV` (`production`), `CORS_ORIGIN`, `OTP_DEMO` (`false`), `TURNSTILE_SECRET_KEY`, `TRUST_PROXY`; optional `PORT` (Render sets it), `PG_POOL_MAX` (default 10) and `OTP_DEMO_CONTACTS` (only used when `OTP_DEMO=true`; see "Demo login" at the top). Rules for their values: see "Before launch".
- **Frontend:** `VITE_API_URL` (the backend's public URL), `VITE_TURNSTILE_SITE_KEY`.
- `VITE_*` values are **baked into the bundle at build time**: a change takes effect only after a new frontend build/deploy, and that build uses whatever code is on `main` at the time.
- Backend variables are read by the **currently deployed** code: adding, removing or renaming one (and the restart Render may do when you save) affects the running release. Removing or renaming a variable the deployed code needs can stop it from starting. No environment-variable change is automatically safe — check which code will read it.
- Every origin the frontend is served from must be listed in the backend's `CORS_ORIGIN`.

### CI and quality checks
- `.github/workflows/ci.yml` runs on pull requests into `main` and on pushes to `main` and `fix/**`: `npm ci` (both apps) → lint (frontend, backend) → frontend build → backend `npm run test:unit`. It never deploys and uses no secrets.
- CI does **not** run the full regression or the CRM-dependent suites (API, browser and integration checks). Run it locally before merging: `npm --prefix backend test` (needs the CRM repo checked out beside this one and Chrome installed; it uses throwaway in-memory databases, never Neon). It is meaningful only when that sibling CRM checkout is at the commit of the CRM version you are testing against (normally the one in production).
- Locally: `npm run lint` (both apps), `npm run build`.

### Database migrations
- The server **does not migrate on start** (`backend/src/lib/db.js`). A deploy therefore leaves the schema alone **only if** the Render build, start and pre-deploy commands run no migrations (`db:migrate`), no `seed` and no database-changing Drizzle Kit command (`drizzle-kit push`/`migrate`). Manually checked in Render: backend build `npm install`, start `npm run start`, no pre-deploy command; frontend build `npm install && npm run build` — none of them runs those.
- `npm --prefix backend run db:generate` (`drizzle-kit generate`) writes new SQL migration files into `backend/drizzle/` from `backend/src/db/schema.js`. It does not touch the database.
- `npm --prefix backend run db:migrate` (`src/scripts/migrate.js`) applies pending migrations from `backend/drizzle/` to the database in `DATABASE_URL`.
- **Enforced local-only:** `db:migrate`, `seed` and the Drizzle Kit commands that connect to a database (`push`, `migrate`, `pull`/`introspect`, `studio`) refuse to run — before connecting — unless `DATABASE_URL` points at `localhost`, `127.0.0.1` or `::1` (with no `host`/`hostaddr` query parameter, which the driver would use instead), and always under `NODE_ENV=production` (`backend/src/lib/localDb.js`; there is no override). `db:generate`, `check`, `up`, `drop` and `export` never connect and are not restricted. Limits: Drizzle Kit run with `--url`/`--schema` instead of the config file, a hand-written script, or a `localhost` tunnel to a remote database are not caught. The real safeguard is that the website's production database user cannot change the schema — that is set by the CRM/database owner, not this repo.
- **The CRM repo owns the shared schema.** Generating migrations, committing generated migration files, or applying migrations — and running `seed` against the shared/production database — all require the CRM schema owner's approval. Schema changes ship from the CRM repo, before the website release that needs them.

### Pre-release checklist (before merging into `main`)
1. Full regression passes locally on the final commit, with `../CRM` at the CRM version in production: `npm --prefix backend test` — 0 failures, no unexpectedly skipped suites.
2. `npm run lint` and `npm run build` pass.
3. The pull request into `main` is reviewed, the **Lint, build and unit tests** check is green and the branch is up to date.
4. Any schema change was already applied by the CRM owner; no website migration is needed (or it was approved).
5. Environment-variable changes are planned: add new ones before the merge only if the currently deployed code tolerates them; remove or rename old ones only after no deployed code reads them (see "Environment variables").
6. The deployment order is planned (see "Deployment order"), and frontend/backend changes that depend on each other (e.g. captcha actions, API fields) stay backward-compatible while the two services deploy at different times.

### Post-deployment verification
1. Both Render deploys started by the merge into `main` — frontend and backend (both auto-deploy On Commit) — finished successfully for that commit.
2. `GET <backend URL>/api/health` returns `{"ok":true,"db":true}` (503 means the database is unreachable).
3. On the live site: the home page loads, a direct link such as `/dashboard` loads (SPA rewrite), and the login and callback forms render with the captcha. Do **not** submit the callback or credit-report form: each submission creates a real lead in the shared CRM database. Do not expect a working login either: OTP codes are not delivered yet (see "Before launch").

### Rollback
1. In the Render dashboard, open the affected service's deploy history and roll back to the last known-good deploy. Roll back both services when the release touched both.
2. A service rollback restores code only: it does **not** undo environment-variable changes or shared CRM database schema changes. Revert environment variables by hand if the release changed them; schema questions go to the CRM schema owner — never roll back the database from this repo.
3. Then fix `main` with a revert pull request (same checks as any release), so the next auto-deploy does not ship the bad commit again. Check the service's auto-deploy setting after a rollback, and make sure it is on again once `main` is fixed.
4. Re-run the post-deployment checks. Never fix forward directly on production.

## Before launch
- **OTP delivery is not implemented** (`backend/src/routes/auth.js`, TODO in `POST /api/auth/otp`): codes are generated, stored hashed with a 5-minute expiry, rate-limited and verified, but never sent by SMS or email — so customers cannot log in in production yet. Demo mode (any 6 digits, code shown on screen) works only under `npm run dev`.
- Lenders (rates, limits, products) come from the shared `lenders` table managed in the CRM. Only the loan types' "from" rates in `frontend/src/lib/loans.js` are indicative sample figures — confirm or replace them.
- Phone/email in `CONTACT` are placeholders from the reference repo.
- Login OTP, callback, credit report and "Apply" go to the backend. Logged-in customers' searches, saved offers, comparisons and requests are kept on the server too (see "Browser data migration").
- Production `.env`: `NODE_ENV=production`, `OTP_DEMO=false` (the server refuses to start with `OTP_DEMO=true` outside `npm run dev`), `TRUST_PROXY=1` behind Render/Nginx, and your real `TURNSTILE_SECRET_KEY` (outside `npm run dev` the server refuses to start without one, or with a `1x0000…` test key). `CORS_ORIGIN` must list every origin the site is served from (e.g. both `https://avodahloans.com` and `https://www.avodahloans.com`): captcha tokens are checked against those hostnames, and the server refuses to start if it names only localhost. Release dependent frontend and API changes in a compatible order (see "Deployment order"): captcha tokens carry a per-form action the API checks.
- The hero photos are local files in `frontend/public/hero/card/` (one `.webp` per loan type, referenced from `frontend/src/components/HomeHero.jsx`). Their licence is not recorded in this repo — confirm it before launch.
