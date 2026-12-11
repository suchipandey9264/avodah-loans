// Prompt 3 — API validation checks (every website endpoint).
// Ported from the audit's scratchpad suite (api.mjs); the checks themselves are unchanged.
// Runs on a throwaway in-memory PostgreSQL (see harness.js) — never Neon, never backend/.env.
// Checks listed in TODO demonstrate issues that are still open: they run and report as TODO until fixed.
import { test } from "node:test";
import { createHash } from "node:crypto";
import { CAPTCHA, NEEDS_CRM, captchaOn, makeCheck, ok, startStack } from "./harness.js";

const TODO = {
};
const OFFLINE = "captcha check needs Cloudflare's test service (TEST_CAPTCHA=off)";
const SKIP_IF_OFFLINE = captchaOn ? {} : Object.fromEntries(["API-A05","API-L04"].map((id) => [id, OFFLINE]));
const SUITE_SKIP = NEEDS_CRM;

if (SUITE_SKIP) test("Prompt 3 — API validation checks (every website endpoint)", { skip: SUITE_SKIP }, () => {});
else {
const stack = await startStack({ crm: false });
// Explicit cleanup in finally: a top-level after() would run as soon as the first awaited test finishes,
// and an error outside a check must still close Chrome/Vite/servers, or the file never ends.
const cleanup = async () => {
  await stack.stop();
  setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
};
try {
const API = stack.apiUrl;
const sql = stack.sql;
const sha = (x) => createHash("sha256").update(x).digest("hex");
/** The old scratchpad control-server paths, mapped onto the harness. */
const ctl = (p) => ({
  "/api/restart": stack.restartApi, "/api/stop": stack.stopApi, "/api/start": stack.startApi,
  "/api/otp-demo/on": () => stack.setOtpDemo(true), "/api/otp-demo/off": () => stack.setOtpDemo(false),
  "/db/stop": stack.stopDb, "/db/start": stack.startDb, "/crm/stop": stack.stopCrm,
})[p]();
const c = makeCheck({ todo: TODO, skip: SKIP_IF_OFFLINE });

async function call(method, path, { body, token, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) { h["Content-Type"] ??= "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(API + path, { method, headers: h, body: payload });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text, headers: r.headers };
}
const is = (r, status, label = "") => ok(r.status === status, `HTTP ${r.status} ${label}${r.text.slice(0, 140)}`);

// fresh state (throwaway DB only)
for (const t of ["timeline_events", "documents", "applications", "leads", "activities", "sessions", "otps"]) await sql(`delete from ${t}`);
await sql("delete from users where role_id is null");
await ctl("/api/otp-demo/on");

/* ---------------- Catalogue ---------------- */
await c("API-C01", "GET /loan-types", "List loan types", "200, 7 types", async () => { const r = await call("GET", "/loan-types"); is(r, 200); ok(r.json.length === 7, `${r.json.length} types`); });
await c("API-C02", "GET /employment-types", "List employment types", "200, 6 types", async () => { const r = await call("GET", "/employment-types"); is(r, 200); ok(r.json.length === 6, `${r.json.length}`); });
await c("API-C03", "GET /lenders", "All lenders, public fields only", "200, 46 lenders, no internal columns", async () => {
  const r = await call("GET", "/lenders"); is(r, 200);
  const keys = Object.keys(r.json.lenders[0]);
  ok(r.json.lenders.length === 46 && !keys.some((k) => ["active", "sortOrder", "createdAt", "payoutPct", "contacts"].includes(k)), `${r.json.lenders.length} lenders, keys ${keys}`);
});
await c("API-C04", "GET /lenders?kind=NBFC", "Filter by kind", "Only NBFCs", async () => { const r = await call("GET", "/lenders?kind=NBFC"); ok(r.json.lenders.length > 0 && r.json.lenders.every((l) => l.kind === "NBFC"), "mixed kinds"); });
await c("API-C05", "GET /lenders?type=gold", "Filter by loan type", "Only lenders with a gold product", async () => { const r = await call("GET", "/lenders?type=gold"); ok(r.json.lenders.length > 0 && r.json.lenders.every((l) => l.products.some((p) => p.type === "gold")), "wrong"); });
await c("API-C06", "GET /lenders?kind=' OR 1=1--", "SQL-injection text in a filter", "200, empty list (parameterised)", async () => { const r = await call("GET", "/lenders?kind=" + encodeURIComponent("' OR 1=1--")); is(r, 200); ok(r.json.lenders.length === 0, `${r.json.lenders.length} lenders`); });
await c("API-C07", "GET /lenders?kind=NBFC&kind=HFC", "Repeated query parameter", "Handled without error", async () => { const r = await call("GET", "/lenders?kind=NBFC&kind=HFC"); is(r, 200); return `ignored → ${r.json.lenders.length} lenders`; });
await c("API-C08", "GET /lenders/sbi", "One lender", "200 with prev/next, eligibility, documents", async () => { const r = await call("GET", "/lenders/sbi"); is(r, 200); ok(r.json.lender.id === "sbi" && r.json.prev && r.json.next && r.json.eligibility && r.json.documents, "missing parts"); });
await c("API-C09", "GET /lenders/nope", "Unknown lender", "404 JSON error", async () => { const r = await call("GET", "/lenders/nope"); is(r, 404); ok(r.json?.error, "no JSON error"); });
const offers = (q) => call("GET", "/offers?" + q);
await c("API-C10", "GET /offers", "No parameters", "400 with field messages", async () => { const r = await offers(""); is(r, 400); ok(r.json.fields?.type, JSON.stringify(r.json)); });
await c("API-C11", "GET /offers", "Unknown loan type", "400 'Unknown loan type'", async () => { const r = await offers("type=mortgage&amount=100000&tenure=5&income=500000"); is(r, 400); ok(/loan type/i.test(r.json.error), r.json.error); });
await c("API-C12", "GET /offers", "Amount below the home-loan minimum", "400 with a readable range", async () => { const r = await offers("type=home&amount=1000&tenure=20&income=1200000"); is(r, 400); ok(!/\d{6,}/.test(r.json.error), `Message: "${r.json.error}"`); });
await c("API-C13", "GET /offers", "Tenure 0 and 2.5", "400 for both", async () => { const a = await offers("type=home&amount=3500000&tenure=0&income=1200000"); const b = await offers("type=home&amount=3500000&tenure=2.5&income=1200000"); ok(a.status === 400 && b.status === 400, `${a.status}/${b.status}`); });
await c("API-C14", "GET /offers", "Income 0", "400", async () => { const r = await offers("type=home&amount=3500000&tenure=20&income=0"); is(r, 400); });
await c("API-C15", "GET /offers", "Income ₹1 a year (site requires ≥ ₹1,00,000)", "400, same rule as the site", async () => { const r = await offers("type=home&amount=3500000&tenure=20&income=1"); is(r, 400, "accepted: "); });
await c("API-C16", "GET /offers", "Tenure not offered for the type (personal, 30 yrs)", "400 'tenure not available'", async () => { const r = await offers("type=personal&amount=500000&tenure=30&income=1200000"); is(r, 400, `count=${r.json?.count} `); });
await c("API-C17", "GET /offers", "Valid search: EMI maths", "200; EMI matches the reducing-balance formula", async () => {
  const r = await offers("type=home&amount=3500000&tenure=20&income=1800000"); is(r, 200);
  const o = r.json.offers.find((x) => x.id === "sbi"); const m = 7.5 / 1200, f = (1 + m) ** 240, want = (3500000 * m * f) / (f - 1);
  ok(Math.abs(o.emi - want) < 0.01 && r.json.count === r.json.offers.length, `emi ${o.emi} vs ${want}`); return `${r.json.count} offers`;
});
await c("API-C18", "GET /offers", "Repeated amount parameter", "400, not a crash", async () => { const r = await offers("type=home&amount=3500000&amount=1&tenure=20&income=1800000"); is(r, 400); });
await c("API-C19", "POST /emi", "Valid body", "200 with emi, totals", async () => { const r = await call("POST", "/emi", { body: { principal: 100000, rate: 12, months: 12 } }); is(r, 200); ok(Math.abs(r.json.emi - 8884.88) < 0.01, `emi ${r.json.emi}`); });
await c("API-C20", "POST /emi", "Principal sent as a string", "400", async () => { const r = await call("POST", "/emi", { body: { principal: "100000", rate: 12, months: 12 } }); is(r, 400); });
await c("API-C21", "POST /emi", "Months 0 / rate 0", "400 for 0 months; rate 0 gives P/n", async () => { const a = await call("POST", "/emi", { body: { principal: 1200, rate: 12, months: 0 } }); const b = await call("POST", "/emi", { body: { principal: 1200, rate: 0, months: 12 } }); ok(a.status === 400 && b.json.emi === 100, `${a.status} / ${b.json?.emi}`); });

/* ---------------- General ---------------- */
await c("API-G01", "GET /api/nope", "Unknown endpoint", "404 JSON", async () => { const r = await call("GET", "/nope"); is(r, 404); ok(r.json?.error === "Not found", r.text); });
await c("API-G02", "GET /api/auth/otp", "Wrong HTTP method", "405 Method Not Allowed", async () => { const r = await call("GET", "/auth/otp"); is(r, 405); ok(r.headers.get("allow") === "POST", `Allow: ${r.headers.get("allow")}`); });
await c("API-G03", "POST /api/leads/callback", "Body over 100 KB", "413 'Request is too large'", async () => { const r = await call("POST", "/leads/callback", { raw: JSON.stringify({ name: "x".repeat(120000) }), headers: { "Content-Type": "application/json" } }); is(r, 413); ok(/too large/i.test(r.json.error), r.json.error); });
await c("API-G04", "POST /api/leads/callback", "Malformed JSON", "400 'Invalid JSON'", async () => { const r = await call("POST", "/leads/callback", { raw: "{bad", headers: { "Content-Type": "application/json" } }); is(r, 400); ok(r.json.error === "Invalid JSON", r.json.error); });
await c("API-G05", "POST /api/emi", "JSON sent as text/plain", "400 validation error, not 500", async () => { const r = await call("POST", "/emi", { raw: JSON.stringify({ principal: 1, rate: 1, months: 1 }), headers: { "Content-Type": "text/plain" } }); is(r, 400); });
await c("API-G06", "CORS", "Request from an unknown origin", "No Access-Control-Allow-Origin header", async () => { const r = await call("GET", "/loan-types", { headers: { Origin: "https://evil.example" } }); ok(!r.headers.get("access-control-allow-origin"), `ACAO: ${r.headers.get("access-control-allow-origin")}`); });
await c("API-G07", "CORS", "Preflight from the site's origin", "204 with allow-origin", async () => { const r = await fetch(API + "/leads/callback", { method: "OPTIONS", headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } }); ok(r.status === 204 && r.headers.get("access-control-allow-origin") === "http://localhost:5173", `${r.status}`); });
// FSA-15: a known path with an unsupported method → 405 with the methods its registered routes accept (no OPTIONS: cors() answers those).
const ID = "123e4567-e89b-12d3-a456-426614174000";
await c("API-G08", "Wrong method on known paths", "App route, mounted routers, route parameter (no token), shared path, trailing slash, HEAD on a POST-only path", "405 + exact Allow; JSON error; security headers kept", async () => {
  const out = [];
  for (const [m, p, allow] of [["DELETE", "/loan-types", "GET, HEAD"], ["PATCH", "/health", "GET, HEAD"], ["PUT", `/me/documents/${ID}`, "DELETE, GET, HEAD"], ["GET", "/me/activity/merge", "DELETE, POST"], ["GET", "/auth/otp/", "POST"], ["HEAD", "/auth/otp", "POST"]]) {
    const r = await call(m, p);
    const good = r.status === 405 && r.headers.get("allow") === allow && (m === "HEAD" ? r.text === "" : r.json?.error === "Method not allowed") && r.headers.get("x-content-type-options") === "nosniff";
    out.push(`${m} ${p} → ${r.status} Allow: ${r.headers.get("allow")}${good ? "" : " ✗ " + r.text.slice(0, 80)}`);
  }
  ok(!out.some((s) => s.includes("✗")), out.join(" | "));
});
await c("API-G09", "Unknown API paths", "GET/POST /nope, /auth/nope, deeper than any route, prefix of real paths", "404 'Not found', no Allow header", async () => {
  const out = [];
  for (const [m, p] of [["GET", "/nope"], ["POST", "/nope"], ["GET", "/auth/nope"], ["GET", "/lenders/x/y"], ["DELETE", "/me"]]) {
    const r = await call(m, p); out.push(`${m} ${p} → ${r.status}${r.status === 404 && r.json?.error === "Not found" && !r.headers.get("allow") ? "" : " ✗"}`);
  }
  ok(!out.some((s) => s.includes("✗")), out.join(" | "));
});
await c("API-G10", "Supported methods unchanged", "HEAD /loan-types; OPTIONS preflight on a known and an unknown path", "200 with no body; 204 from CORS for both", async () => {
  const h = await call("HEAD", "/loan-types");
  const pre = (p) => fetch(API + p, { method: "OPTIONS", headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST" } });
  const a = await pre("/auth/otp"); const b = await pre("/nope");
  ok(h.status === 200 && h.text === "" && a.status === 204 && b.status === 204 && a.headers.get("access-control-allow-origin") === "http://localhost:5173", `HEAD ${h.status} body ${h.text.length}; OPTIONS ${a.status}/${b.status}`);
});

/* ---------------- Tokens ---------------- */
const login = async (phone, name) => (await call("POST", "/auth/verify", { body: { phone, otp: "000000", name } })).json;
const A = await login("9000000001", "Asha Rao");
const B = await login("9000000002", "Bina Das");

await c("API-M01", "GET /auth/me", "No token", "401 'Please log in'", async () => { const r = await call("GET", "/auth/me"); is(r, 401); ok(r.json.error === "Please log in", r.text); });
await c("API-M02", "GET /auth/me", "Made-up token", "401", async () => { const r = await call("GET", "/auth/me", { token: "f".repeat(64) }); is(r, 401); });
await c("API-M03", "GET /auth/me", "Valid token", "200 with id, name, phone, email, since, profile", async () => { const r = await call("GET", "/auth/me", { token: A.token }); is(r, 200); ok(["id", "name", "phone", "email", "since", "profile"].every((k) => k in r.json.user), JSON.stringify(r.json)); });

/* ---------------- Profile ---------------- */
const patch = (body, token = A.token) => call("PATCH", "/me/profile", { body, token });
await c("API-P01", "PATCH /me/profile", "No token", "401", async () => { const r = await call("PATCH", "/me/profile", { body: {} }); is(r, 401); });
await c("API-P02", "PATCH /me/profile", "Bad PAN", "400 field 'pan'", async () => { const r = await patch({ pan: "ABC123" }); is(r, 400); ok(r.json.fields?.pan, r.text); });
await c("API-P03", "PATCH /me/profile", "Field name with a dot", "400", async () => { const r = await patch({ "a.b": "x" }); is(r, 400); });
await c("API-P04", "PATCH /me/profile", "Name with digits (R2D2)", "400 field 'name'", async () => { const r = await patch({ name: "R2D2" }); is(r, 400); });
await c("API-P04b", "PATCH /me/profile", "Devanagari / Tamil names; Devanagari digits; '@'", "Names accepted (200); digits and symbols refused (400, field 'name') — FSA-21", async () => {
  // The profile route validates the name but keeps the account's own (owned by CRM staff, B-4); storage is checked by UF12c.
  const out = [];
  for (const n of ["अनिल कुमार", "முருகன் செல்வம்"]) { const r = await patch({ name: n }); out.push(`${n}: ${r.status}`); if (r.status !== 200) out.push("FAIL"); }
  for (const n of ["१२३ Ravi", "Ravi@Kumar", "<b>Ravi</b>"]) { const r = await patch({ name: n }); out.push(`${n}: ${r.status}`); if (r.status !== 400 || !r.json.fields?.name) out.push("FAIL"); }
  ok(!out.includes("FAIL"), out.join(" | "));
});
await c("API-P05", "PATCH /me/profile", "Date of birth 'not-a-date'", "400", async () => { const r = await patch({ dob: "not-a-date" }); is(r, 400, "accepted: "); });
await c("API-P06", "PATCH /me/profile", "Phone 'abc' (email users can add a phone)", "400", async () => { const r = await patch({ phone: "abc" }); is(r, 400, "accepted: "); });
await c("API-P07", "PATCH /me/profile", "Nested employment.officialEmail 'nope'", "400", async () => { const r = await patch({ employment: { officialEmail: "nope", monthlySalary: "-5" } }); is(r, 400, "accepted: "); });
await c("API-P08", "PATCH /me/profile", "61 fields", "400 'too many fields'", async () => { const body = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`k${i}`, "v"])); const r = await patch(body, B.token); is(r, 400); });
await c("API-P09", "PATCH /me/profile", "Value of 501 characters", "400", async () => { const r = await patch({ address: "x".repeat(501) }); is(r, 400); });
await c("API-P10", "PATCH /me/profile", "Two levels of nesting / array value", "400 for both", async () => { const a = await patch({ a: { b: { c: 1 } } }); const b = await patch({ a: [1, 2] }); ok(a.status === 400 && b.status === 400, `${a.status}/${b.status}`); });
await c("API-P11", "PATCH /me/profile", "Valid update with lower-case PAN", "200; PAN stored upper-case", async () => { const r = await patch({ city: "Pune", pan: "abcde1234f" }); is(r, 200); ok(r.json.profile.pan === "ABCDE1234F", r.json.profile.pan); });
await c("API-P12", "PATCH /me/profile", "Body is an array", "400", async () => { const r = await call("PATCH", "/me/profile", { body: [1], token: A.token }); is(r, 400); });

/* ---------------- Activity ---------------- */
await c("API-AC1", "POST /me/activity/:list", "Unknown list", "404", async () => { const r = await call("POST", "/me/activity/hacks", { body: {}, token: A.token }); is(r, 404); });
await c("API-AC2", "POST /me/activity/searches", "Item over 4,000 characters", "400", async () => { const r = await call("POST", "/me/activity/searches", { body: { q: "x".repeat(4100) }, token: A.token }); is(r, 400); });
await c("API-AC3", "PUT /me/activity", "101 saved items", "400", async () => { const r = await call("PUT", "/me/activity", { body: { saved: Array.from({ length: 101 }, () => ({})) }, token: A.token }); is(r, 400); });
await c("API-AC4", "POST /me/activity/searches", "Valid item", "201 with server timestamp", async () => { const r = await call("POST", "/me/activity/searches", { body: { query: "?type=home" }, token: A.token }); is(r, 201); ok(typeof r.json.ts === "number", r.text); });
await c("API-AC5", "DELETE /me/activity/:list", "Names every object has: constructor, toString, __proto__, hasOwnProperty (A6)", "404 'Only searches and saved offers…' for each, not 500", async () => {
  const rs = await Promise.all(["constructor", "toString", "__proto__", "hasOwnProperty"].map((l) => call("DELETE", `/me/activity/${l}?key=x`, { token: A.token })));
  ok(rs.every((r) => r.status === 404 && /Only searches and saved offers/.test(r.json?.error)), rs.map((r) => `${r.status} ${r.json?.error}`).join(" | "));
});
await c("API-AC6", "DELETE /me/activity/saved", "Remove one saved offer by key", "200; that item gone, the other kept", async () => {
  for (const key of ["home:ac6-a", "home:ac6-b"]) await call("POST", "/me/activity/saved", { body: { key, name: key }, token: A.token });
  const r = await call("DELETE", `/me/activity/saved?key=${encodeURIComponent("home:ac6-a")}`, { token: A.token });
  is(r, 200);
  const keys = r.json.list.map((x) => x.key);
  ok(!keys.includes("home:ac6-a") && keys.includes("home:ac6-b"), keys.join(", "));
});

/* ---------------- Applications ---------------- */
const app = (body, token = A.token) => call("POST", "/applications", { body, token });
const good = { id: "sbi", name: "State Bank of India", type: "home", loanAmount: 3500000, tenureMonths: 240, rate: 7.5, emi: 28195, emp: "salaried", pincode: "400001" };
await c("API-AP01", "POST /applications", "No token", "401", async () => { const r = await call("POST", "/applications", { body: good }); is(r, 401); });
await c("API-AP02", "POST /applications", "Empty body", "400 with fields", async () => { const r = await app({}); is(r, 400); ok(r.json.fields?.id, r.text); });
await c("API-AP03", "POST /applications", "Unknown loan type / amount 'abc' / negative amount / negative EMI", "400 for each", async () => {
  const s = await Promise.all([app({ ...good, type: "mortgage" }), app({ ...good, loanAmount: "abc" }), app({ ...good, loanAmount: -5 }), app({ ...good, emi: -1 })]);
  ok(s.every((r) => r.status === 400), s.map((r) => r.status).join(","));
});
await c("API-AP04", "POST /applications", "Details over 8,000 characters", "400", async () => { const r = await app({ ...good, notes: "x".repeat(9000) }); is(r, 400); });
await c("API-AP05", "POST /applications", "Valid; tries to set status 'approved' and its own ref", "201; status 'submitted', server-made ref", async () => { const r = await app({ ...good, status: "approved", ref: "HACK1" }); is(r, 201); ok(r.json.status === "submitted" && r.json.ref !== "HACK1" && /^AVD/.test(r.json.ref), JSON.stringify(r.json)); });
await c("API-AP06", "POST /applications", "Same offer again", "409 or the existing application (no duplicate)", async () => { const r = await app(good); const [{ n }] = await sql("select count(*)::int as n from applications a join users u on u.id = a.user_id where u.phone = '9000000001'"); ok(n === 1, `HTTP ${r.status}; ${n} rows for the same offer`); });
await c("API-AP07", "GET /applications", "Another customer's list", "Only their own applications", async () => { const r = await call("GET", "/applications", { token: B.token }); is(r, 200); ok(r.json.length === 0, `${r.json.length} visible`); });

/* ---------------- Documents ---------------- */
const PNG = Buffer.from("89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA6364F8FFBF1E000502027F1A0C2D0000000049454E44AE426082", "hex");
const up = (q, buf, token = A.token) => fetch(`${API}/me/documents?${q}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" }, body: buf }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
let docId;
await c("API-D01", "POST /me/documents", "No token", "401", async () => { const r = await fetch(`${API}/me/documents?kind=pan`, { method: "POST", body: PNG }); ok(r.status === 401, `${r.status}`); });
await c("API-D02", "POST /me/documents", "Missing / unknown kind", "400 for both", async () => { const a = await up("", PNG); const b = await up("kind=passport", PNG); ok(a.status === 400 && b.status === 400, `${a.status}/${b.status}`); });
await c("API-D03", "POST /me/documents", "Empty file", "400 'The file is empty'", async () => { const r = await up("kind=pan&name=a.png", Buffer.alloc(0)); ok(r.status === 400, `${r.status} ${JSON.stringify(r.json)}`); });
await c("API-D04", "POST /me/documents", "Text file renamed .pdf", "415", async () => { const r = await up("kind=pan&name=a.pdf", Buffer.from("hello")); ok(r.status === 415, `${r.status}`); });
await c("API-D05", "POST /me/documents", "File over 5 MB", "413 'Files must be 5 MB or smaller'", async () => { const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]); const r = await up("kind=pan&name=big.png", big); ok(r.status === 413 && /5 MB/.test(r.json?.error), `${r.status} ${JSON.stringify(r.json)}`); });
await c("API-D06", "POST /me/documents", "Valid PNG; path in the name", "201; folders stripped from the name", async () => { const r = await up("kind=pan&name=" + encodeURIComponent("../../etc/pan.png"), PNG); ok(r.status === 201 && r.json.name === "pan.png" && r.json.status === "uploaded", JSON.stringify(r.json)); docId = r.json.id; });
await c("API-D07", "POST /me/documents", "Exact same file again", "409", async () => { const r = await up("kind=pan&name=again.png", PNG); ok(r.status === 409, `${r.status}`); });
await c("API-D08", "POST /me/documents", "No file name given", "Saved with a usable name (keeps an extension)", async () => { const r = await up("kind=photo", Buffer.concat([PNG, Buffer.from([1])])); ok(r.status === 201 && /\.\w+$/.test(r.json.name), `name "${r.json?.name}"`); });
await c("API-D08b", "POST /me/documents", "Name's extension doesn't match the content (SEC-09)", "Stored with the real type's extension; matching .pdf / .jpeg kept", async () => {
  const PDF = Buffer.from("%PDF-1.4\nsec09");
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x53, 0x09]);
  const cases = [["x.html", PDF, "x.pdf"], ["", Buffer.concat([PDF, Buffer.from([1])]), "document.pdf"], ["pan.pdf", Buffer.concat([PDF, Buffer.from([2])]), "pan.pdf"], ["photo.jpeg", JPG, "photo.jpeg"], ["photo.png", Buffer.concat([JPG, Buffer.from([1])]), "photo.jpg"]];
  const got = [];
  for (const [name, buf] of cases) { const r = await up(`kind=other${name ? "&name=" + encodeURIComponent(name) : ""}`, buf); got.push(r.status === 201 ? r.json.name : `HTTP ${r.status}`); if (r.status === 201) await call("DELETE", `/me/documents/${r.json.id}`, { token: A.token }); }
  ok(got.every((n, i) => n === cases[i][2]), got.join(", "));
});
await c("API-D09", "GET /me/documents/:id", "Own file", "200, real type, nosniff, no-store", async () => { const r = await fetch(`${API}/me/documents/${docId}`, { headers: { Authorization: `Bearer ${A.token}` } }); ok(r.status === 200 && r.headers.get("content-type") === "image/png" && r.headers.get("x-content-type-options") === "nosniff" && /no-store/.test(r.headers.get("cache-control")), `${r.status} ${r.headers.get("content-type")}`); });
await c("API-D10", "GET/DELETE /me/documents/:id", "Another customer's file id", "404 for both (no access)", async () => { const g = await fetch(`${API}/me/documents/${docId}`, { headers: { Authorization: `Bearer ${B.token}` } }); const d = await fetch(`${API}/me/documents/${docId}`, { method: "DELETE", headers: { Authorization: `Bearer ${B.token}` } }); ok(g.status === 404 && d.status === 404, `${g.status}/${d.status}`); });
await c("API-D11", "GET /me/documents/:id", "Malformed id", "400", async () => { const r = await call("GET", "/me/documents/not-a-uuid", { token: A.token }); is(r, 400); });
await c("API-D12", "DELETE /me/documents/:id", "Document already verified by staff", "409", async () => { await sql(`update documents set status = 'verified' where id = '${docId}'`); const r = await call("DELETE", `/me/documents/${docId}`, { token: A.token }); is(r, 409); });
// Moves a customer's documents 2 days back, so a setup that needs many uploads stays under the 20-a-day cap (A2).
const backdate = (phone) => sql(`update documents set created_at = created_at - interval '2 days' where customer_id = (select id from users where phone = '${phone}')`);
await c("API-D13", "POST /me/documents", "31st document", "429 with a clear message", async () => { for (let i = 0; i < 28; i++) { await up(`kind=other&name=f${i}.png`, Buffer.concat([PNG, Buffer.from([i + 10])])); await backdate("9000000001"); } const r = await up("kind=other&name=last.png", Buffer.concat([PNG, Buffer.from([99])])); ok(r.status === 429 && /30/.test(r.json?.error), `${r.status} ${JSON.stringify(r.json)}`); });

/* Daily cap (A2) and parallel uploads (A8). New customers; a restart resets the in-memory per-IP limits first. */
await ctl("/api/restart");
const png = (tag) => Buffer.concat([PNG, Buffer.from(String(tag))]);
const statuses = (rs) => rs.map((r) => r.status).sort().join(",");
await c("API-D14", "POST /me/documents", "20 uploads within 24 hours, then a 21st", "20 × 201, then 429 'try again tomorrow'", async () => {
  const C = await login("9000000031", "Chitra Iyer");
  const got = [];
  for (let i = 0; i < 20; i++) got.push((await up(`kind=other&name=d${i}.png`, png(`d14-${i}`), C.token)).status);
  const r = await up("kind=other&name=more.png", png("d14-more"), C.token);
  ok(got.every((s) => s === 201) && r.status === 429 && /tomorrow/.test(r.json?.error), `${got.join(",")} then ${r.status} ${JSON.stringify(r.json)}`);
});
await c("API-D15", "POST /me/documents", "20 uploads, each deleted again, then another upload", "429: deleted uploads still count; nothing live", async () => {
  const D = await login("9000000032", "Divya Nair");
  for (let i = 0; i < 20; i++) {
    const u = await up(`kind=other&name=d${i}.png`, png(`d15-${i}`), D.token);
    if (u.status !== 201) return ok(false, `upload ${i}: ${u.status}`);
    const d = await call("DELETE", `/me/documents/${u.json.id}`, { token: D.token });
    if (d.status !== 204) return ok(false, `delete ${i}: ${d.status}`);
  }
  const r = await up("kind=other&name=again.png", png("d15-again"), D.token);
  const list = await call("GET", "/me/documents", { token: D.token });
  ok(r.status === 429 && /tomorrow/.test(r.json?.error) && list.json.length === 0, `${r.status} ${JSON.stringify(r.json)}; ${list.json.length} live`);
});
await c("API-D16", "POST /me/documents", "29 live documents, then 5 different files at once", "one 201, four 429 (30-document limit); 30 live", async () => {
  const E = await login("9000000033", "Esha Gupta");
  for (let i = 0; i < 29; i++) { if ((await up(`kind=other&name=d${i}.png`, png(`d16-${i}`), E.token)).status !== 201) return ok(false, `setup upload ${i}`); await backdate("9000000033"); }
  const rs = await Promise.all([0, 1, 2, 3, 4].map((i) => up(`kind=other&name=p${i}.png`, png(`d16-p${i}`), E.token)));
  const list = await call("GET", "/me/documents", { token: E.token });
  ok(statuses(rs) === "201,429,429,429,429" && rs.filter((r) => r.status === 429).every((r) => /30/.test(r.json?.error)) && list.json.length === 30, `${statuses(rs)}; ${list.json.length} live`);
});
await c("API-D17", "POST /me/documents", "The same file 5 times at once", "one 201, four 409; one live copy", async () => {
  const F = await login("9000000034", "Farah Khan");
  const rs = await Promise.all([0, 1, 2, 3, 4].map(() => up("kind=pan&name=same.png", png("d17-same"), F.token)));
  const list = await call("GET", "/me/documents", { token: F.token });
  ok(statuses(rs) === "201,409,409,409,409" && list.json.length === 1, `${statuses(rs)}; ${list.json.length} live`);
});
await c("API-D18", "POST /me/documents", "Two customers upload at the same moment", "201 for both (the lock is per customer)", async () => {
  const [G, H] = [await login("9000000035", "Gita Menon"), await login("9000000036", "Hema Pillai")];
  const rs = await Promise.all([up("kind=pan&name=g.png", png("d18-g"), G.token), up("kind=pan&name=h.png", png("d18-h"), H.token)]);
  ok(statuses(rs) === "201,201", statuses(rs));
});

/* ---------------- OTP sending ---------------- */
await ctl("/api/restart");
const otp = (body) => call("POST", "/auth/otp", { body: { captchaToken: CAPTCHA, ...body } });
await c("API-A01", "POST /auth/otp", "Empty body", "400 field 'phone'", async () => { const r = await otp({}); is(r, 400); ok(r.json.fields?.phone, r.text); });
await c("API-A02", "POST /auth/otp", "Phone with spaces around it", "200", async () => { const r = await otp({ phone: " 9000000011 " }); is(r, 200); });
await c("API-A03", "POST /auth/otp", "Upper-case email", "200, channel email", async () => { const r = await otp({ email: "USER@Example.COM" }); is(r, 200); ok(r.json.channel === "email", r.text); });
await c("API-A04", "POST /auth/otp", "Email without a proper domain (a@b)", "400", async () => { const r = await otp({ email: "a@b" }); is(r, 400); });
await c("API-A05", "POST /auth/otp", "No captcha token", "400 'Please complete the security check'", async () => { const r = await call("POST", "/auth/otp", { body: { phone: "9000000012" } }); is(r, 400); ok(/security check/i.test(r.json.error), r.json.error); });
await c("API-A06", "POST /auth/otp", "6th request from one IP in 10 minutes", "429 with Retry-After", async () => { const r = await otp({ phone: "9000000013" }); is(r, 429); ok(r.headers.get("retry-after"), "no Retry-After"); });
await ctl("/api/restart");
await c("API-A07", "POST /auth/otp", "4th code to the same number in 10 minutes", "429", async () => { for (let i = 0; i < 3; i++) await otp({ phone: "9000000014" }); const r = await otp({ phone: "9000000014" }); is(r, 429); });
await c("API-A08", "POST /auth/otp", "Demo mode response", "Code returned only in demo mode (known S1)", async () => "devOtp is returned while OTP_DEMO=true — already reported as S1");

/* ---------------- OTP verification (demo OFF) ---------------- */
await ctl("/api/otp-demo/off");
const verify = (body) => call("POST", "/auth/verify", { body });
const setCode = (id, code, { tries = 0, expired = false } = {}) => sql(`insert into otps (identifier, code_hash, tries, expires_at) values ('${id}', '${sha(code)}', ${tries}, now() ${expired ? "-" : "+"} interval '5 minutes') on conflict (identifier) do update set code_hash = excluded.code_hash, tries = excluded.tries, expires_at = excluded.expires_at`);
await c("API-V01", "POST /auth/verify", "Missing / non-numeric code", "400 'Enter the 6-digit code'", async () => { const a = await verify({ phone: "9000000021" }); const b = await verify({ phone: "9000000021", otp: "12a456" }); ok(a.status === 400 && b.status === 400 && /6-digit/.test(a.json.error), `${a.status}/${b.status} ${a.json?.error}`); });
await c("API-V02", "POST /auth/verify", "No code was ever requested", "400 'Code expired or too many attempts'", async () => { const r = await verify({ phone: "9000000021", otp: "123456" }); is(r, 400); ok(/expired/i.test(r.json.error), r.json.error); });
await c("API-V03", "POST /auth/verify", "Wrong code", "400 'Incorrect code'", async () => { await setCode("9000000022", "123456"); const r = await verify({ phone: "9000000022", otp: "654321" }); is(r, 400); ok(r.json.error === "Incorrect code", r.json.error); });
await c("API-V04", "POST /auth/verify", "Right code after 5 wrong tries", "400 (locked)", async () => { await setCode("9000000023", "123456", { tries: 5 }); const r = await verify({ phone: "9000000023", otp: "123456" }); is(r, 400); });
await c("API-V05", "POST /auth/verify", "Right code after it expired", "400", async () => { await setCode("9000000024", "123456", { expired: true }); const r = await verify({ phone: "9000000024", otp: "123456" }); is(r, 400); });
await c("API-V06", "POST /auth/verify", "Right code, then the same code again", "200 then 400 (single use)", async () => { await setCode("9000000025", "123456"); const a = await verify({ phone: "9000000025", otp: "123456", name: "Real User" }); const b = await verify({ phone: "9000000025", otp: "123456" }); ok(a.status === 200 && a.json.token && b.status === 400, `${a.status}/${b.status}`); });
await c("API-V07", "POST /auth/verify", "Name of 81 characters", "400", async () => { await setCode("9000000026", "123456"); const r = await verify({ phone: "9000000026", otp: "123456", name: "A".repeat(81) }); is(r, 400); });
await c("API-V08", "POST /auth/verify", "Name '<b>Hacker</b> 123' (not a real name)", "400, same name rule as every other form", async () => { await setCode("9000000027", "123456"); const r = await verify({ phone: "9000000027", otp: "123456", name: "<b>Hacker</b> 123" }); const [u] = await sql("select name from users where phone = '9000000027'"); ok(r.status === 400, `HTTP ${r.status}; stored name "${u?.name}"`); });
await c("API-V09", "POST /auth/verify", "11th attempt from one IP in 10 minutes", "429", async () => { const r = await verify({ phone: "9000000028", otp: "111111" }); is(r, 429); });
await ctl("/api/otp-demo/on");

/* ---------------- Leads ---------------- */
await ctl("/api/restart");
const lead = (path, body) => call("POST", path, { body: { captchaToken: CAPTCHA, ...body } });
await c("API-L01", "POST /leads/callback", "Empty / 1-letter name / name with digits / bad phone / bad email", "400 for each", async () => {
  const s = await Promise.all([lead("/leads/callback", {}), lead("/leads/callback", { name: "A", phone: "9000000031" }), lead("/leads/callback", { name: "Ravi123", phone: "9000000031" }), lead("/leads/callback", { name: "Ravi", phone: "12345" }), lead("/leads/callback", { name: "Ravi", phone: "9000000031", email: "x@" })]);
  ok(s.every((r) => r.status === 400), s.map((r) => r.status).join(","));
});
await ctl("/api/restart");
await c("API-L02", "POST /leads/callback", "Message of 1,001 characters", "400", async () => { const r = await lead("/leads/callback", { name: "Ravi", phone: "9000000031", message: "x".repeat(1001) }); is(r, 400); });
await c("API-L03", "POST /leads/callback", "Valid; tries to set kind 'crm' and handled", "201; saved as a website callback", async () => { const r = await lead("/leads/callback", { name: "Ravi Kumar", phone: "9000000031", kind: "crm", handled: true }); is(r, 201); const [row] = await sql("select kind, source, handled, status from leads where phone = '9000000031'"); ok(row.kind === "callback" && row.source === "website_callback" && row.handled === false && row.status === "new", JSON.stringify(row)); });
await c("API-L04", "POST /leads/callback", "No captcha token", "400", async () => { const r = await call("POST", "/leads/callback", { body: { name: "Ravi Kumar", phone: "9000000032" } }); is(r, 400); });
await c("API-L05", "POST /leads/credit-report", "Consent sent as the string \"true\" / bad PAN", "400 for both", async () => { const a = await lead("/leads/credit-report", { name: "Ravi Kumar", phone: "9000000033", pan: "ABCDE1234F", consent: "true" }); const b = await lead("/leads/credit-report", { name: "Ravi Kumar", phone: "9000000033", pan: "XX", consent: true }); ok(a.status === 400 && b.status === 400, `${a.status}/${b.status}`); });
await ctl("/api/restart");
await c("API-L06", "POST /leads/credit-report", "Valid", "201; PAN and consent stored", async () => { const r = await lead("/leads/credit-report", { name: "Ravi Kumar", phone: "9000000034", pan: "abcde1234f", consent: true }); is(r, 201); const [row] = await sql("select details, source from leads where phone = '9000000034'"); ok(row.details.pan === "ABCDE1234F" && row.details.consent === true && row.source === "website_credit_report", JSON.stringify(row)); });
await c("API-L07", "POST /leads/callback", "Same number submits twice", "Second request merged or refused (one open lead per number, as the CRM requires)", async () => { await lead("/leads/callback", { name: "Ravi Kumar", phone: "9000000035" }); await lead("/leads/callback", { name: "Ravi Kumar", phone: "9000000035" }); const [{ n }] = await sql("select count(*)::int as n from leads where phone = '9000000035'"); ok(n === 1, `${n} open leads for one number`); });
await c("API-L08", "POST /leads/callback", "6th request from one IP in an hour", "429 with message", async () => { for (let i = 0; i < 2; i++) await lead("/leads/callback", { name: "Ravi Kumar", phone: "900000004" + i }); const r = await lead("/leads/callback", { name: "Ravi Kumar", phone: "9000000036" }); is(r, 429); ok(/hour/.test(r.json.error), r.json.error); });
await ctl("/api/restart");
await c("API-L09", "POST /leads/callback", "Five mistakes (400s) then a valid request", "Valid request accepted (validation errors shouldn't use up the hourly allowance)", async () => { for (let i = 0; i < 5; i++) await lead("/leads/callback", { name: "R", phone: "9000000037" }); const r = await lead("/leads/callback", { name: "Ravi Kumar", phone: "9000000037" }); is(r, 201, "blocked: "); });
await ctl("/api/restart");
await c("API-L10", "POST /leads/callback", "Logged-in visitor", "Lead linked to the user; request shown in their activity", async () => { const r = await call("POST", "/leads/callback", { body: { captchaToken: CAPTCHA, name: "Asha Rao", phone: "9000000001" }, token: A.token }); is(r, 201); const [row] = await sql("select l.user_id is not null as linked, jsonb_array_length(a.callbacks) as n from leads l join activities a on a.user_id = l.user_id where l.phone = '9000000001'"); ok(row?.linked && row.n === 1, JSON.stringify(row)); });

/* ---------------- Database down ---------------- */
await ctl("/db/stop");
await c("API-X01", "GET /lenders (DB down)", "Database unreachable", "503 with a 'temporarily unavailable' message", async () => { const r = await call("GET", "/lenders"); ok(r.status === 503, `HTTP ${r.status} ${r.text}`); });
await c("API-X02", "GET /health (DB down)", "Database unreachable", "503 {ok:false, db:false}", async () => { const r = await call("GET", "/health"); ok(r.status === 503 && r.json.db === false, `${r.status} ${r.text}`); });
await c("API-X03", "POST /emi (DB down)", "Logged-in user uses the EMI tool (needs no database)", "200", async () => { const a = await call("POST", "/emi", { body: { principal: 1200, rate: 0, months: 12 } }); const b = await call("POST", "/emi", { body: { principal: 1200, rate: 0, months: 12 }, token: A.token }); ok(a.status === 200 && b.status === 200, `anonymous ${a.status}, logged in ${b.status} ${b.text}`); });
await ctl("/db/start");
await c("API-X04", "GET /lenders (DB back)", "Database returns", "200 without restarting the API", async () => { const r = await call("GET", "/lenders"); is(r, 200); });

} finally {
  await cleanup();
}
}
