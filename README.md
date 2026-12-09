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
| `/login` | Mobile + OTP login (demo — any 6 digits) |
| `/emi-calculator` | EMI calculator + formula |
| `/credit-score` | Interactive score gauge + free report request form |
| `/support` | Searchable help centre, contact options, callback form |

Every step lives in the URL, so the browser back button and shared links work.

## Where things live
- `frontend/src/lib/loans.js` – loan types, employment types, **lender catalogue and offer matching** (`getOffers`)
- `frontend/src/lib/content.js` – marketing copy, FAQs, testimonials, contact details
- `frontend/src/lib/auth.jsx` – front-end-only session (replace with real OTP auth)
- `frontend/src/lib/activity.js` – per-user activity log behind the dashboard (stored in this browser; replace with API)
- `frontend/src/lib/motion.js` – GSAP + Lenis setup; `src/lib/emi.js` – EMI maths
- `frontend/src/pages/` – one file per route; `src/components/` – shared sections

## Browser data migration
Since Phase 3.2 a logged-in customer's dashboard data (searches, saved offers, comparisons, request history, profile, applications) lives on the server and is held only in memory in the browser — nothing personal is written to browser storage, and logout clears it. Guests' activity stays in the browser (`avodah.activity.guest`) and is merged into their account once at login (the server merge is idempotent; the browser copy is removed only after the server confirms). The offline development demo keeps its data in `avodah.activity.demo`.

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

## Before launch
- Lender rates, limits and features in `loans.js` are **sample data** — replace with live data from the API.
- Phone/email in `CONTACT` are placeholders from the reference repo.
- Login OTP, callback, credit report and "Apply" go to the backend. Logged-in customers' searches, saved offers, comparisons and requests are kept on the server too (see "Browser data migration").
- Production `.env`: `NODE_ENV=production`, `OTP_DEMO=false` (the server refuses to start with `OTP_DEMO=true` outside `npm run dev`), `TRUST_PROXY=1` behind Render/Nginx, and your real `TURNSTILE_SECRET_KEY` (outside `npm run dev` the server refuses to start without one, or with a `1x0000…` test key). `CORS_ORIGIN` must list every origin the site is served from (e.g. both `https://avodahloans.com` and `https://www.avodahloans.com`): captcha tokens are checked against those hostnames, and the server refuses to start if it names only localhost. Deploy the frontend together with the API: captcha tokens carry a per-form action the API checks.
- The hero photo is hot-linked from Unsplash; download it into `public/` (or use your own) for production.
