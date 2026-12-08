// Prompt 5 — security checks (website and its trust boundary with the CRM).
// Ported from the audit's scratchpad suite (sec.mjs); the checks themselves are unchanged.
// Runs on a throwaway in-memory PostgreSQL (see harness.js) — never Neon, never backend/.env.
// Checks listed in TODO demonstrate issues that are still open: they run and report as TODO until fixed.
import { test } from "node:test";
import { createHash } from "node:crypto";
import http from "node:http";
import { CAPTCHA, NEEDS_CRM, NEEDS_CRM_API, captchaOn, makeCheck, ok, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startSite } from "./site.js";

const TODO = {};
const OFFLINE = "captcha check needs Cloudflare's test service (TEST_CAPTCHA=off)";
const SKIP_IF_OFFLINE = captchaOn ? {} : Object.fromEntries([].map((id) => [id, OFFLINE]));
const SUITE_SKIP = NEEDS_CRM || NEEDS_CRM_API || NEEDS_BROWSER;

if (SUITE_SKIP) test("Prompt 5 — security checks (website and its trust boundary with the CRM)", { skip: SUITE_SKIP }, () => {});
else {
const stack = await startStack({ crm: true });
const site = await startSite(stack.apiPort);
const browser = await launchBrowser();
// Explicit cleanup in finally: a top-level after() would run as soon as the first awaited test finishes,
// and an error outside a check must still close Chrome/Vite/servers, or the file never ends.
const cleanup = async () => {
  await within(browser.close());
  await within(site.close());
  await stack.stop();
  setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
};
try {
const BASE = site.url, SITE = BASE;
const API = stack.apiUrl, WAPI = stack.apiUrl, CAPI = stack.crmUrl;
const sql = stack.sql;
const sha = (x) => createHash("sha256").update(x).digest("hex");
/** The old scratchpad control-server paths, mapped onto the harness. */
const ctl = (p) => ({
  "/api/restart": stack.restartApi, "/api/stop": stack.stopApi, "/api/start": stack.startApi,
  "/api/otp-demo/on": () => stack.setOtpDemo(true), "/api/otp-demo/off": () => stack.setOtpDemo(false),
  "/db/stop": stack.stopDb, "/db/start": stack.startDb, "/crm/stop": stack.stopCrm,
})[p]();
const t = makeCheck({ todo: TODO, skip: SKIP_IF_OFFLINE });

async function api(method, path, { body, token, headers = {}, raw, base = WAPI } = {}) {
  const h = { ...headers }; if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw; if (body !== undefined && raw === undefined) { h["Content-Type"] ??= "application/json"; payload = JSON.stringify(body); }
  const t0 = Date.now(); const r = await fetch(base + path, { method, headers: h, body: payload }); const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers, ms: Date.now() - t0 };
}
for (const x of ["timeline_events", "documents", "applications", "leads", "activities", "otps"]) await sql(`delete from ${x}`);
await sql("delete from sessions where kind = 'customer'"); await sql("delete from users where role_id is null");
await ctl("/api/otp-demo/on");
const verifyDemo = async (phone, name = "Sec User") => (await api("POST", "/auth/verify", { body: { phone, otp: "000000", name } })).json.token;
const STAFF = (await api("POST", "/auth/login", { base: CAPI, body: { email: "audit.admin@example.com", password: "Audit-Pass-2026x" } })).json.token;

/* ---------- 9. Headers, CORS, CSRF ---------- */
await t("SC01", "Security headers", "API response headers (GET /api/health)", "No X-Powered-By; CSP/HSTS/X-Frame-Options/nosniff set", async () => {
  const h = (await api("GET", "/health")).headers; const have = (k) => h.get(k) != null;
  const missing = ["content-security-policy", "strict-transport-security", "x-frame-options", "x-content-type-options", "referrer-policy"].filter((k) => !have(k));
  ok(!have("x-powered-by") && !missing.length, `x-powered-by: ${h.get("x-powered-by")}; missing: ${missing.join(", ")}`);
});
await t("SC02", "CORS", "Preflight from evil origin asking to send Authorization", "No Access-Control-Allow-Origin", async () => {
  const r = await fetch(WAPI + "/me/profile", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "PATCH", "Access-Control-Request-Headers": "authorization,content-type" } });
  ok(!r.headers.get("access-control-allow-origin"), `ACAO: ${r.headers.get("access-control-allow-origin")}`);
});
await t("SC03", "CSRF", "Cross-site form-style POSTs (text/plain, urlencoded) to lead and profile endpoints", "Rejected (no cookies; JSON + bearer token required)", async () => {
  const a = await api("POST", "/leads/callback", { raw: `{"name":"Csrf Test","phone":"9000000901","captchaToken":"${CAPTCHA}"}`, headers: { "Content-Type": "text/plain", Origin: "https://evil.example" } });
  const b = await api("PATCH", "/me/profile", { raw: "city=Hacked", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" } });
  ok(a.status === 400 && b.status === 401, `${a.status}/${b.status}`); return `text/plain → ${a.status}; urlencoded profile → ${b.status}`;
});

/* ---------- 6. Injection / ReDoS ---------- */
await ctl("/api/restart");
await t("SC04", "Input validation (ReDoS)", "POST /auth/verify with a crafted ~98 KB 'email' (no captcha on this endpoint)", "Rejected in milliseconds; other users unaffected", async () => {
  const evil = "a@" + "a.".repeat(48900) + "@";
  const attack = api("POST", "/auth/verify", { body: { email: evil, otp: "123456" } });
  await wait(150); const probe = await api("GET", "/loan-types"); const r = await attack;
  ok(r.ms < 500 && probe.ms < 500, `attack request took ${r.ms} ms (HTTP ${r.status}); an unrelated GET /loan-types sent meanwhile waited ${probe.ms} ms`);
});
const probe = () => new Promise((res) => { const t0 = Date.now(); http.get({ host: "127.0.0.1", port: stack.apiPort, path: "/api/loan-types", agent: false }, (r) => { r.resume(); r.on("end", () => res(Date.now() - t0)); }).on("error", (e) => res(`${e.code} after ${Date.now() - t0} ms`)); });
await t("SC04b", "Input validation (ReDoS)", "PATCH /api/me/profile with a crafted ~98 KB email (any logged-in customer)", "Rejected in milliseconds; other users unaffected", async () => {
  await ctl("/api/restart"); const tok = await verifyDemo("9000000943", "Redos Check"); const evil = "a@" + "a.".repeat(48900) + "@";
  const t0 = Date.now(); const attack = api("PATCH", "/me/profile", { token: tok, body: { email: evil } });
  await wait(150); const p = await probe(); const r = await attack;
  ok(r.ms < 500 && typeof p === "number" && p < 500, `attack HTTP ${r.status} in ${Date.now() - t0} ms; an unrelated request waited ${p} ms`);
});
await t("SC04c", "Input validation (ReDoS)", "POST /api/leads/callback with a crafted ~98 KB email (after captcha)", "Rejected in milliseconds", async () => {
  const evil = "a@" + "a.".repeat(48900) + "@"; const r = await api("POST", "/leads/callback", { body: { name: "Redos Check", phone: "9000000944", email: evil, captchaToken: CAPTCHA } });
  ok(r.ms < 500, `HTTP ${r.status} in ${r.ms} ms (CPU time spent after the captcha check)`);
});
await t("SC05", "Injection", "SQL-looking text in profile values and document names", "Stored literally; database intact", async () => {
  const tok = await verifyDemo("9000000902");
  const p = await api("PATCH", "/me/profile", { token: tok, body: { address: "x'); drop table users; --" } });
  const [{ n }] = await sql("select count(*)::int as n from users"); ok(p.status === 200 && p.json.profile.address.includes("drop table") && n > 0, `${p.status}`);
});

/* ---------- 3. OTP brute force ---------- */
await ctl("/api/otp-demo/off");
await t("SC06", "OTP brute force", "Wrong guesses, then request a new code", "Guess counter not reset by resending (or a daily cap per number)", async () => {
  const phone = "9000000903";
  await api("POST", "/auth/otp", { body: { phone, captchaToken: CAPTCHA } });
  for (let i = 0; i < 4; i++) await api("POST", "/auth/verify", { body: { phone, otp: String(100000 + i) } });
  const [a] = await sql(`select tries from otps where identifier = '${phone}'`);
  await api("POST", "/auth/otp", { body: { phone, captchaToken: CAPTCHA } });
  const [b] = await sql(`select tries from otps where identifier = '${phone}'`);
  ok(b.tries >= a.tries, `tries ${a.tries} → ${b.tries} after resend: each new code gives 5 fresh guesses; 3 codes per 10 min per number ⇒ 15 guesses/10 min ≈ 2,160/day per number from rotating IPs (≈0.2%/day, ≈6%/month to take over a chosen account)`);
});
await t("SC07", "Rate limiting", "6 code requests from one IP, each with a different X-Forwarded-For (TRUST_PROXY=0)", "6th still refused (header ignored)", async () => {
  await ctl("/api/restart"); let last;
  for (let i = 0; i < 6; i++) last = await api("POST", "/auth/otp", { body: { phone: `90000009${10 + i}`, captchaToken: CAPTCHA }, headers: { "X-Forwarded-For": `203.0.113.${i + 1}` } });
  ok(last.status === 429, `6th → ${last.status}`); return "Spoofed header ignored with TRUST_PROXY=0 (must match the real proxy count in production)";
});
await ctl("/api/otp-demo/on");

/* ---------- 12. Website → CRM trust boundary ---------- */
await ctl("/api/restart");
let cust;
await t("SC08", "Website → CRM trust boundary", "Customer writes CRM-only fields through PATCH /api/me/profile", "Refused — only staff set Aadhaar (last 4), alternate phone, state, permanent address", async () => {
  const tok = await verifyDemo("9000000920", "Trust Test");
  const r = await api("PATCH", "/me/profile", { token: tok, body: { aadhaarLast4: "0000", alternatePhone: "9111111111", state: "Goa", permanentAddress: "Not my address" } });
  cust = (await sql("select id from users where phone = '9000000920'"))[0].id;
  const c = await api("GET", `/customers/${cust}`, { base: CAPI, token: STAFF }); const s = JSON.stringify(c.json);
  ok(r.status >= 400, `website API ${r.status}; CRM customer now shows aadhaarLast4 "0000": ${s.includes('"0000"')}, state Goa: ${s.includes("Goa")}`);
});
await t("SC09", "Storage abuse", "One profile key holding thousands of nested fields (just under 100 KB)", "Refused or capped", async () => {
  const tok = await verifyDemo("9000000921");
  const big = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`k${i}`, "x".repeat(25)]));
  const r = await api("PATCH", "/me/profile", { token: tok, body: { employment: big } });
  const [{ bytes }] = await sql("select pg_column_size(profile)::int as bytes from users where phone = '9000000921'");
  ok(r.status >= 400, `HTTP ${r.status}; stored profile ${bytes} bytes. Up to 60 such keys per account ⇒ several MB per customer`);
});
await t("SC10", "Data exposure", "GET /api/applications fields for a CRM-handled file", "Only customer-facing fields (no assignee, payout, rejection notes)", async () => {
  const tok = await verifyDemo("9000000922");
  await api("POST", "/applications", { token: tok, body: { id: "sbi", name: "State Bank of India", type: "home", loanAmount: 3500000, tenureMonths: 240, rate: 7.5, emi: 28195 } });
  const keys = Object.keys((await api("GET", "/applications", { token: tok })).json[0]);
  ok(!keys.some((k) => /assigned|processing|lender_?ref|rejection|sanction|createdBy|contact/i.test(k)), keys.join(","));
});
await t("SC11", "Data exposure", "Staff token on GET /api/auth/me (INT-04 path)", "No password hash, role or lockout fields leaked", async () => {
  const r = await api("GET", "/auth/me", { token: STAFF }); const s = JSON.stringify(r.json ?? {});
  ok(!/password|hash|role|failed|locked/i.test(s), `HTTP ${r.status}: ${s.slice(0, 160)}`); return `HTTP ${r.status} (INT-04 open) but only public fields returned`;
});

/* ---------- 7. Uploads ---------- */
await t("SC12", "File upload", "PDF header followed by HTML/script (polyglot); SVG; HTML", "Polyglot served only as PDF with nosniff; SVG and HTML refused", async () => {
  const tok = await verifyDemo("9000000923"); const up = (buf, name) => fetch(`${WAPI}/me/documents?kind=other&name=${name}`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/octet-stream" }, body: buf });
  const poly = await (await up(Buffer.from("%PDF-1.4\n<html><script>alert(document.domain)</script></html>"), "x.html")).json();
  const svg = (await up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "x.svg")).status;
  const html = (await up(Buffer.from("<!doctype html><script>alert(1)</script>"), "x.html")).status;
  const g = await fetch(`${WAPI}/me/documents/${poly.id}`, { headers: { Authorization: `Bearer ${tok}` } });
  ok(g.headers.get("content-type") === "application/pdf" && g.headers.get("x-content-type-options") === "nosniff" && svg === 415 && html === 415, `polyglot served as ${g.headers.get("content-type")}, svg ${svg}, html ${html}`);
  return `polyglot kept name "${poly.name}" but is served as application/pdf + nosniff; SVG ${svg}; HTML ${html}`;
});

/* ---------- 3. Sessions ---------- */
// Phase 3.5 (approved): normal logout ends only that device; "Log out of all devices" is the way to end them all.
await t("SC13", "Sessions", "Two devices logged in; 'Log out of all devices' on one", "A way to end all sessions (e.g. after a stolen phone/token)", async () => {
  const a = await verifyDemo("9000000924"); const b = await verifyDemo("9000000924");
  await api("POST", "/auth/logout-all", { token: a }); const still = await api("GET", "/auth/me", { token: b });
  const [{ n }] = await sql("select count(*)::int as n from sessions s join users u on u.id = s.user_id where u.phone = '9000000924'");
  ok(still.status === 401, `other device still valid (HTTP ${still.status}); ${n} live session(s), each lasting 30 days; no 'log out everywhere' endpoint and the CRM cannot revoke customer sessions`);
});

/* ---------- Browser: redirect + storage ---------- */
async function loginWith(next, phone) {
  const p = await (await browser.newContext()).newPage(); p.setDefaultTimeout(15000);
  await ctl("/api/restart");
  await p.goto(`${SITE}/login?next=${encodeURIComponent(next)}`); await p.fill("#l-name", "Redirect Test"); await p.fill("#l-contact", phone);
  await p.getByRole("button", { name: /Send OTP/ }).click(); await p.getByRole("button", { name: "Fill it" }).click(); await p.getByRole("button", { name: /Verify & continue/ }).click();
  await wait(2000); return p;
}
await t("SC14", "Open redirect", "Log in with next=https://evil.example/phish and next=//evil.example", "Stay on the site", async () => {
  const out = [];
  for (const [n, ph] of [["https://evil.example/phish", "9000000930"], ["//evil.example", "9000000931"], ["/\\evil.example", "9000000933"]]) { const p = await loginWith(n, ph); out.push(`${n} → ${p.url()}`); await p.context().close(); }
  ok(out.every((s) => s.includes(new URL(SITE).host)), out.join(" | ")); return out.join(" | ");
});
await t("SC14b", "Open redirect", "Log in with next=/support; then, logged in, open /login with hostile next values", "Safe path kept; every hostile value → /dashboard on this site (S10)", async () => {
  const p = await loginWith("/support", "9000000934"); const out = [`/support → ${new URL(p.url()).pathname}`];
  const site = new URL(SITE).host; let bad = new URL(p.url()).pathname !== "/support";
  for (const n of ["//evil.example", "/\\evil.example", "/\\/evil.example", "https://evil.example/x", "javascript:alert(1)", "/\t/evil.example", "dashboard", "/login?next=/support"]) {
    await p.goto(`${SITE}/login?next=${encodeURIComponent(n)}`); await p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 5000 }).catch(() => {});
    const u = new URL(p.url()); out.push(`${JSON.stringify(n)} → ${u.host}${u.pathname}`); if (u.host !== site || u.pathname !== "/dashboard") bad = true;
  }
  await p.context().close(); ok(!bad, out.join(" | "));
});
await t("SC15", "Browser storage", "Log out, then inspect localStorage", "No personal or financial data left behind", async () => {
  const p = await loginWith("/dashboard", "9000000932");
  await p.goto(SITE + "/offers?type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000"); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
  await p.goto(SITE + "/dashboard?tab=profile"); await p.getByRole("button", { name: /Log out/ }).first().click(); await wait(800);
  const left = await p.evaluate(() => Object.keys(localStorage).map((k) => `${k}: ${localStorage.getItem(k).slice(0, 90)}`)); await p.context().close();
  ok(!left.some((s) => /9000000932|income|pincode/.test(s)), left.join(" || "));
});

} finally {
  await cleanup();
}
}
