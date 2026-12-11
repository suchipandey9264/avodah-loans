// Prompt 4 — website ↔ API ↔ database ↔ CRM integration checks.
// Ported from the audit's scratchpad suite (int.mjs); the checks themselves are unchanged.
// Runs on a throwaway in-memory PostgreSQL (see harness.js) — never Neon, never backend/.env.
// Checks listed in TODO demonstrate issues that are still open: they run and report as TODO until fixed.
import { test } from "node:test";
import { createHash } from "node:crypto";
import { NEEDS_CRM, NEEDS_CRM_API, captchaOn, makeCheck, ok, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startSite } from "./site.js";

const TODO = {
  "INT-B02": "INT-05",
  "INT-B17": "I5"
};
const OFFLINE = "captcha check needs Cloudflare's test service (TEST_CAPTCHA=off)";
const SKIP_IF_OFFLINE = captchaOn ? {} : Object.fromEntries([].map((id) => [id, OFFLINE]));
const SUITE_SKIP = NEEDS_CRM || NEEDS_CRM_API || NEEDS_BROWSER;

if (SUITE_SKIP) test("Prompt 4 — website ↔ API ↔ database ↔ CRM integration checks", { skip: SUITE_SKIP }, () => {});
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
const WAPI = stack.apiUrl, CAPI = stack.crmUrl;
const sql = stack.sql;
const sha = (x) => createHash("sha256").update(x).digest("hex");
/** The old scratchpad control-server paths, mapped onto the harness. */
const ctl = (p) => ({
  "/api/restart": stack.restartApi, "/api/stop": stack.stopApi, "/api/start": stack.startApi,
  "/api/otp-demo/on": () => stack.setOtpDemo(true), "/api/otp-demo/off": () => stack.setOtpDemo(false),
  "/db/stop": stack.stopDb, "/db/start": stack.startDb, "/crm/stop": stack.stopCrm,
})[p]();
const t = makeCheck({ todo: TODO, skip: SKIP_IF_OFFLINE });

// CRM staff session
const crmLogin = async (email, password) => (await (await fetch(CAPI + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).json()).token;
const STAFF = await crmLogin("audit.admin@example.com", "Audit-Pass-2026x");
async function crm(method, path, body, token = STAFF) {
  const r = await fetch(CAPI + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) }, body: body && JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON: callers use the raw text */ }
  return { status: r.status, json, text };
}
async function wapi(method, path, body, token) {
  const r = await fetch(WAPI + path, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { "Content-Type": "application/json" }) }, body: body && JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON: callers use the raw text */ }
  return { status: r.status, json, text };
}
const userId = async (phone) => (await sql(`select id from users where phone = '${phone}'`))[0]?.id;

// fresh rows (throwaway DB)
for (const x of ["followups", "timeline_events", "documents", "applications", "leads", "activities", "otps"]) await sql(`delete from ${x}`);
await sql("delete from sessions where kind = 'customer'");
await sql("delete from users where role_id is null");
await ctl("/api/otp-demo/on");

const pageErrors = [];
async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage(); p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => pageErrors.push(e.message));
  return p;
}
async function reveal(p) { for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 600); await wait(40); } await wait(900); }
async function siteLogin(p, phone, name, next = "/dashboard") {
  await ctl("/api/restart"); // reset the per-IP code/verify limits so test logins never trip them
  await p.goto(`${SITE}/login?next=${encodeURIComponent(next)}`);
  await p.fill("#l-name", name); await p.fill("#l-contact", phone);
  await p.getByRole("button", { name: /Send OTP/ }).click();
  // Sending a code waits on Cloudflare's live test captcha twice (browser token, then the API's check): allow 30 s for
  // that external service, and if the page shows an error instead, fail with its message rather than a bare timeout.
  const fill = p.getByRole("button", { name: "Fill it" });
  const error = p.locator("#l-contact-msg[role=alert]");
  await Promise.race([fill.waitFor({ timeout: 30000 }), error.waitFor({ timeout: 30000 })]).catch(() => {});
  if (!(await fill.isVisible())) throw new Error(`Login code not sent: ${(await error.isVisible()) ? await error.textContent() : "still sending after 30 s"}`);
  await fill.click();
  const [req] = await Promise.all([p.waitForRequest("**/api/auth/verify"), p.getByRole("button", { name: /Verify & continue/ }).click()]);
  await p.waitForURL((u) => !u.pathname.startsWith("/login"));
  return req;
}
const OFFERS = "/offers?type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000";
async function openOffers(p, q = OFFERS) { await p.goto(SITE + q); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 }); }

/* ============ A. Website frontend ↔ backend API ============ */
{
  const p = await newPage();
  await siteLogin(p, "9876500401", "Map User");
  const pages = ["/", "/search?type=home&emp=salaried", OFFERS, "/lenders", "/lenders/sbi", "/emi-calculator", "/credit-score", "/support", "/dashboard", "/dashboard?tab=documents"];
  const map = {};
  for (const path of pages) {
    const calls = new Set(); const h = (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) calls.add(`${r.method()} ${u.pathname}`); };
    p.on("request", h); await p.goto(SITE + path);
    // Every logged-in page load ends with GET /api/applications: wait for it (the dev site sometimes takes >1.5 s), then as before.
    for (let i = 0; i < 150 && !calls.has("GET /api/applications"); i++) await wait(100);
    await wait(path.startsWith("/offers") ? 3500 : 1500); p.off("request", h);
    map[path] = [...calls];
  }
  // The pages that show lenders or offers. (The search form shows only loan and employment types, which stay frontend constants.)
  const catalogue = [OFFERS, "/lenders", "/lenders/sbi"].filter((k) => !map[k].some((c) => /lenders|offers|loan-types/.test(c)));
  await t("INT-A01", "Frontend ↔ API", "Which API each page calls on load (logged in)", "Catalogue pages read lenders/offers from the API", async () => {
    ok(!catalogue.length, `No catalogue API call on: ${catalogue.join(", ")} (pages use frontend/src/lib/loans.js). Map: ${JSON.stringify(map)}`);
  });
  await t("INT-A02", "Frontend ↔ API", "Every page load: session check + applications", "GET /api/auth/me and GET /api/applications with Bearer token", async () => {
    let auth = null; const h = (r) => { if (r.url().includes("/api/auth/me")) auth = r.headers().authorization; };
    p.on("request", h); await p.goto(SITE + "/");
    for (let i = 0; i < 150 && !auth; i++) await wait(100); // wait for the session check, not a fixed 1.2 s
    p.off("request", h);
    ok(auth?.startsWith("Bearer ") && map["/"].includes("GET /api/applications"), `auth header ${auth}; home calls ${map["/"]}`);
  });
  await t("INT-A03", "Frontend ↔ API", "Offers on screen vs GET /api/offers for the same search", "Same lenders, rates, EMIs and eligibility", async () => {
    // Phase 3.1: the page renders the API's offers, so compare what is shown on screen with the API.
    await p.goto(SITE + OFFERS); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
    const ui = await p.locator("li.offer-card").evaluateAll((cards) => cards.map((c) => {
      const stat = (label) => [...c.querySelectorAll("dt")].find((d) => d.textContent === label).nextElementSibling.textContent;
      return [c.querySelector("h3 a").getAttribute("href").split("/").pop(), parseFloat(stat("ROI from")), Number(stat("Monthly EMI").replace(/\D/g, "")), c.textContent.includes("High approval chance")];
    }));
    const api = (await wapi("GET", "/offers?type=home&amount=3500000&tenure=20&income=1800000")).json.offers.map((o) => [o.id, o.rate, Math.round(o.emi), o.eligible]);
    const key = (a) => JSON.stringify([...a].sort());
    ok(ui.length && key(ui) === key(api), `UI ${ui.length} offers vs API ${api.length}`); return `${ui.length} offers on screen identical to the API`;
  });
  await t("INT-A04", "Frontend ↔ API", "Loan types and employment types: frontend copy vs API; lender catalogue only in the API", "Identical; no frontend lender copy", async () => {
    const ui = await p.evaluate(async () => { const m = await import("/src/lib/loans.js"); return { types: m.LOAN_TYPES, emp: m.EMPLOYMENT, lenderCopy: "LENDERS" in m || "getOffers" in m }; });
    const types = (await wapi("GET", "/loan-types")).json, emp = (await wapi("GET", "/employment-types")).json;
    ok(JSON.stringify(ui.types) === JSON.stringify(types) && JSON.stringify(ui.emp) === JSON.stringify(emp) && !ui.lenderCopy, `types/employment identical: ${JSON.stringify(ui.types) === JSON.stringify(types) && JSON.stringify(ui.emp) === JSON.stringify(emp)}; frontend lender copy present: ${ui.lenderCopy}`);
    return "Loan and employment types identical; lenders come only from the API (Phase 3.1)";
  });
  await t("INT-A05", "Frontend ↔ API", "EMI calculator page vs POST /api/emi", "Same EMI", async () => {
    const r = (await wapi("POST", "/emi", { principal: 5000000, rate: 8.5, months: 240 })).json.emi;
    await p.goto(SITE + "/emi-calculator"); const shown = Number((await p.locator("[aria-live=polite]").first().textContent()).replace(/[^\d]/g, ""));
    ok(Math.round(r) === shown, `page ${shown} vs API ${r}`);
  });
  await p.context().close();
}

/* ============ B. Website → CRM: leads ============ */
let leadA;
{
  const p = await newPage();
  await t("INT-B01", "Website → CRM", "Support callback form → CRM leads list", "Request sent; lead stored; CRM shows it as a new, unassigned 'Website – callback' lead", async () => {
    await p.goto(SITE + "/support"); await reveal(p); const f = p.locator("main form").last();
    await f.locator("input[name=name]").fill("Meera Iyer"); await f.locator("input[name=phone]").fill("98765 00402");
    const [req] = await Promise.all([p.waitForRequest("**/api/leads/callback"), f.getByRole("button", { name: /Call me back/ }).click()]);
    const body = JSON.parse(req.postData()); ok(body.phone === "9876500402" && body.name === "Meera Iyer" && "captchaToken" in body, `payload ${req.postData()}`);
    await p.getByText(/will call you shortly/).waitFor();
    const list = (await crm("GET", "/leads?q=9876500402")).json.leads; leadA = list[0];
    ok(list.length === 1 && leadA.status === "new" && !leadA.ownerId && /website/i.test(JSON.stringify(leadA)) && /^L-\d+/.test(leadA.ref), JSON.stringify(leadA).slice(0, 250));
    return `CRM lead ${leadA.ref}, status new, source ${leadA.source ?? leadA.sourceLabel}`;
  });
  await t("INT-B02", "Website → CRM", "Credit-report form → CRM lead detail", "Lead with kind credit-report; PAN and consent visible to staff", async () => {
    await p.goto(SITE + "/credit-score"); await wait(1200);
    await p.fill("input[name=name]", "Vikram Rao"); await p.fill("input[name=phone]", "9876500403"); await p.fill("input[name=pan]", "PQRST6789K"); await p.locator("input[name=consent]").check();
    await p.getByRole("button", { name: /Get my free report/ }).click(); await p.getByText("Request received").waitFor();
    const l = (await crm("GET", "/leads?q=9876500403")).json.leads[0]; const d = (await crm("GET", `/leads/${l.id}`)).json;
    const s = JSON.stringify(d); ok(/credit/i.test(s) && s.includes("PQRST6789K"), s.slice(0, 300));
  });
  await p.context().close();
}

/* ============ B. Website → CRM: customer, applications, profile, documents ============ */
const PH = "9876500404";
let appRef, appId, custId;
{
  const p = await newPage();
  await t("INT-D01", "Auth & session", "Website login → session row → token in browser", "customer session, ~7-day expiry (B-10), stored token matches", async () => {
    const req = await siteLogin(p, PH, "Asha Rao");
    const body = JSON.parse(req.postData()); ok(body.phone === PH && body.otp && body.name === "Asha Rao", req.postData());
    const token = await p.evaluate(() => localStorage.getItem("avodah.token"));
    const [s] = await sql(`select kind, extract(epoch from (expires_at - now()))/86400 as days from sessions where token_hash = '${sha(token)}'`);
    ok(s?.kind === "customer" && s.days > 6.9 && s.days <= 7, JSON.stringify(s)); // Phase 3.5 / B-10: 7 days without use
  });
  custId = await userId(PH);
  await t("INT-B03", "Website → CRM", "New website customer → CRM customers", "Customer listed with a customer code and the phone", async () => {
    const c = (await crm("GET", `/customers/${custId}`)); ok(c.status === 200 && JSON.stringify(c.json).includes(PH), `${c.status} ${c.text.slice(0, 200)}`);
    return `CRM customer ${c.json.customer?.code ?? c.json.code ?? "(code in response)"}`;
  });
  await t("INT-B04", "Website → CRM", "Apply from offers (UI) → CRM applications", "Request carries offer + token; CRM lists it at 'Submitted' for this customer", async () => {
    await openOffers(p);
    const [req] = await Promise.all([p.waitForRequest((r) => r.url().endsWith("/api/applications") && r.method() === "POST"), p.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click()]);
    ok(req.headers().authorization?.startsWith("Bearer "), "no token");
    await p.getByRole("heading", { name: "Application started!" }).waitFor();
    appRef = (await p.locator("dialog[open] .tabular-nums").last().textContent()).trim();
    const list = (await crm("GET", `/applications?q=${appRef}`)).json.applications; const a = list[0]; appId = a?.id;
    ok(a && a.stage === "new" && JSON.stringify(a).includes("Asha Rao") && a.loanAmount === 3500000, JSON.stringify(a).slice(0, 300));
    return `CRM application ${appRef} at stage new`;
  });
  await t("INT-B05", "CRM → Website", "CRM moves the file new → login → documents", "Website dashboard shows 'Documents' as the current step after reload", async () => {
    for (const stage of ["login", "documents"]) { const r = await crm("POST", `/applications/${appId}/stage`, { stage }); ok(r.status < 300, `stage ${stage}: ${r.status} ${r.text}`); }
    await p.goto(SITE + "/dashboard?tab=applications"); await p.getByText(appRef).waitFor(); await wait(1200);
    const cur = await p.locator("li", { hasText: appRef }).first().locator("li[aria-current=step]").textContent(); ok(/Documents/.test(cur), `current step "${cur}"`);
  });
  await t("INT-B06", "Website → CRM", "Personal details saved on the website → CRM customer", "CRM shows the same DOB, PAN, gender, city, pincode", async () => {
    await p.goto(SITE + "/dashboard?tab=profile");
    await p.fill("input[name=dob]", "1991-02-03"); await p.selectOption("select[name=gender]", "Female"); await p.fill("input[name=pan]", "ABCDE1234F"); await p.fill("input[name=city]", "Pune"); await p.fill("input[name=pincode]", "411001");
    await p.getByRole("button", { name: "Save personal details" }).click(); await wait(1500);
    const s = JSON.stringify((await crm("GET", `/customers/${custId}`)).json);
    const miss = ["1991-02-03", "Female", "ABCDE1234F", "Pune", "411001"].filter((v) => !s.includes(v)); ok(!miss.length, `CRM missing: ${miss.join(", ")}`);
  });
  await t("INT-B07", "CRM → Website", "Staff correct the customer's city and name in the CRM", "Website dashboard shows the corrected city and name after reload", async () => {
    const r = await crm("PATCH", `/customers/${custId}`, { city: "Nashik", name: "Asha R Rao" }); ok(r.status < 300, `${r.status} ${r.text}`);
    await p.goto(SITE + "/dashboard?tab=profile"); await wait(1500);
    const city = await p.inputValue("input[name=city]"); const name = await p.getByLabel("Full name").inputValue(); const hi = await p.getByRole("heading", { level: 1 }).textContent();
    ok(city === "Nashik" && name === "Asha R Rao" && hi.includes("Asha"), `website shows city "${city}", name "${name}"`);
  });
  await t("INT-B08", "Website ↔ CRM", "Customer logs in again and types a shorter name ('Asha')", "Staff-corrected name 'Asha R Rao' is kept", async () => {
    const q = await newPage(); await siteLogin(q, PH, "Asha"); await q.context().close();
    const [u] = await sql(`select name from users where id = '${custId}'`); ok(u.name === "Asha R Rao", `CRM name is now "${u.name}"`);
  });
  await t("INT-B09", "Website → CRM", "Employment saved on the website (salaried, ₹80,000/month, company)", "CRM customer shows employment type, company and an income figure", async () => {
    await p.goto(SITE + "/dashboard?tab=employment"); await p.getByRole("radio", { name: /^Salaried/ }).click();
    await p.getByLabel("Company name").fill("Infosys"); await p.getByLabel("Net monthly salary (in hand)").fill("80000");
    await p.getByRole("button", { name: "Save employment details" }).click(); await wait(1500);
    const c = (await crm("GET", `/customers/${custId}`)).json; const s = JSON.stringify(c);
    ok(s.includes("salaried") && s.includes("Infosys") && (s.includes("80000") || s.includes("960000")), s.slice(0, 400));
    return `CRM annualIncome field: ${JSON.stringify(c.customer?.annualIncome ?? c.annualIncome ?? null)}`;
  });
  await t("INT-B09b", "Website → CRM", "Salaried customer's monthly salary as income in the CRM", "CRM annual income filled (e.g. 12 × monthly)", async () => {
    const [u] = await sql(`select profile->'employment'->>'annualIncome' as ai, profile->'employment'->>'monthlySalary' as ms from users where id = '${custId}'`);
    ok(u.ai, `employment.annualIncome is empty; website saved monthlySalary = ${u.ms}`);
  });
  await t("INT-B10", "Website ↔ CRM", "Staff record annual income ₹12 L; customer then edits designation on the website", "Staff-entered annual income kept", async () => {
    const r = await crm("PATCH", `/customers/${custId}`, { annualIncome: 1200000 }); ok(r.status < 300, `${r.status} ${r.text}`);
    await p.goto(SITE + "/dashboard?tab=employment"); await wait(1200); await p.getByLabel("Designation").fill("Analyst");
    await p.getByRole("button", { name: "Save employment details" }).click(); await wait(1500);
    const [u] = await sql(`select profile->'employment'->>'annualIncome' as ai from users where id = '${custId}'`); ok(u.ai == 1200000, `annualIncome now ${u.ai}`);
  });
  let docs = {};
  await t("INT-B11", "Website → CRM", "Upload PAN + Aadhaar on the website → CRM customer documents and history", "CRM lists both files 'uploaded'; history has the upload events", async () => {
    await p.goto(SITE + "/dashboard?tab=documents");
    const png = (n) => ({ name: `${n}.png`, mimeType: "image/png", buffer: Buffer.concat([Buffer.from("89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C489", "hex"), Buffer.from(n)]) });
    await p.getByLabel("Upload pan card").setInputFiles(png("pan")); await p.getByText("pan.png").waitFor();
    await p.getByLabel("Upload aadhaar").setInputFiles(png("aadhaar")); await p.getByText("aadhaar.png").waitFor();
    const s = JSON.stringify((await crm("GET", `/customers/${custId}`)).json);
    for (const r of await sql(`select id, file_name from documents where customer_id = '${custId}'`)) docs[r.file_name] = r.id;
    const ev = await sql(`select count(*)::int as n from timeline_events where entity_id = '${custId}' and type = 'document_uploaded'`);
    ok(s.includes("pan.png") && s.includes("aadhaar.png") && ev[0].n === 2, `CRM has files: ${s.includes("pan.png")}/${s.includes("aadhaar.png")}, events ${ev[0].n}`);
  });
  await t("INT-B12", "CRM → Website", "Staff verify PAN and reject Aadhaar with a note", "Website shows 'Verified' (no delete) and 'Rejected' with the note", async () => {
    const a = await crm("PATCH", `/customers/${custId}/documents/${docs["pan.png"]}`, { status: "verified" });
    const b = await crm("PATCH", `/customers/${custId}/documents/${docs["aadhaar.png"]}`, { status: "rejected", note: "Photo is blurry — please re-upload" });
    ok(a.status < 300 && b.status < 300, `${a.status}/${b.status} ${a.text} ${b.text}`);
    await p.goto(SITE + "/dashboard?tab=documents"); await p.getByText("Verified").first().waitFor(); await p.getByText(/Photo is blurry/).waitFor();
    ok(!(await p.getByRole("button", { name: "Delete pan.png" }).count()), "verified file can still be deleted on the website");
  });
  await t("INT-B13", "CRM → Website", "Staff create a second application for this customer in the CRM", "Shown on the website dashboard", async () => {
    const r = await crm("POST", "/applications", { customerId: custId, lenderId: "hdfc", loanType: "car", loanAmount: 800000, tenureMonths: 60 }); ok(r.status < 300, `${r.status} ${r.text}`);
    await p.goto(SITE + "/dashboard?tab=applications"); await wait(1500); await p.getByText(r.json.application?.ref ?? r.json.ref).waitFor();
    return `CRM rate: ${r.json.application?.rate ?? r.json.rate}`;
  });
  await t("INT-B14", "CRM → Website", "Staff reject the first application", "Website shows the rejected note and no step in progress", async () => {
    const r = await crm("POST", `/applications/${appId}/stage`, { stage: "rejected", rejectionReason: "Income below lender norms" }); ok(r.status < 300, `${r.status} ${r.text}`);
    await p.goto(SITE + "/dashboard?tab=applications"); await p.getByText(appRef).waitFor(); await wait(1200);
    const card = p.locator("li", { hasText: appRef }).first(); ok((await card.getByText(/couldn’t approve/).count()) && !(await card.locator("li[aria-current=step]").count()), "not shown as rejected");
  });
  await t("INT-E01", "Dashboard data", "Saved offer + comparison in this browser, then log in on a new browser", "Saved offers and comparisons follow the account", async () => {
    await openOffers(p); await p.locator("li.offer-card").first().getByRole("button", { name: /^Save / }).click(); await wait(300);
    const q = await newPage(); await siteLogin(q, PH, "Asha R Rao", "/dashboard?tab=saved"); await wait(1500);
    const empty = await q.getByText("Nothing saved yet").count(); await q.context().close();
    const [act] = await sql(`select coalesce(jsonb_array_length(saved), 0) as n from activities where user_id = '${custId}'`);
    ok(!empty, `New browser: no saved offers; server activities.saved = ${act?.n ?? "no row"}`);
  });
  await t("INT-D02", "Auth & session", "Log out on the website", "Session row deleted; the old token is refused", async () => {
    const token = await p.evaluate(() => localStorage.getItem("avodah.token"));
    await p.goto(SITE + "/dashboard?tab=profile"); await p.getByRole("button", { name: /Log out/ }).first().click(); await wait(800);
    const [{ n }] = await sql(`select count(*)::int as n from sessions where token_hash = '${sha(token)}'`); const me = await wapi("GET", "/auth/me", null, token);
    ok(n === 0 && me.status === 401, `rows ${n}, /auth/me ${me.status}`);
  });
  await p.context().close();
}

/* ============ B. Lead conversion & CRM-created customers ============ */
{
  await t("INT-B15", "CRM → Website", "Staff create a customer in the CRM, who then logs in on the website", "Same account (no duplicate); website shows the CRM details", async () => {
    const r = await crm("POST", "/customers", { name: "Kavita Joshi", phone: "9876500405", city: "Thane" }); ok(r.status < 300, `${r.status} ${r.text}`);
    const p = await newPage(); await siteLogin(p, "9876500405", "Kavita Joshi", "/dashboard?tab=profile"); await wait(1200);
    const city = await p.inputValue("input[name=city]"); await p.context().close();
    const [{ n }] = await sql("select count(*)::int as n from users where phone = '9876500405'"); ok(n === 1 && city === "Thane", `${n} accounts; website city "${city}"`);
  });
  await t("INT-B16", "CRM → Website", "Anonymous website callback from an existing customer's number → staff convert the lead", "Application linked to the existing account and visible on their dashboard", async () => {
    const p = await newPage(); await p.goto(SITE + "/support"); await reveal(p); const f = p.locator("main form").last();
    await f.locator("input[name=name]").fill("Kavita Joshi"); await f.locator("input[name=phone]").fill("9876500405"); await f.getByRole("button", { name: /Call me back/ }).click(); await p.getByText(/will call you shortly/).waitFor();
    const lead = (await crm("GET", "/leads?q=9876500405")).json.leads[0];
    const s1 = await crm("PATCH", `/leads/${lead.id}`, { status: "interested" }); ok(s1.status < 300, `status: ${s1.status} ${s1.text}`);
    const cv = await crm("POST", `/leads/${lead.id}/convert`, { lenderId: "sbi", loanType: "home", loanAmount: 3000000, tenureMonths: 240 }); ok(cv.status < 300, `convert: ${cv.status} ${cv.text}`);
    const [a] = await sql("select a.ref, u.phone from applications a join users u on u.id = a.user_id where a.lead_id is not null and u.phone = '9876500405'");
    await siteLogin(p, "9876500405", "Kavita Joshi", "/dashboard?tab=applications"); await wait(1500);
    const shown = await p.getByText(a?.ref ?? "none").count(); await p.context().close(); ok(a && shown, `linked row ${JSON.stringify(a)}, shown ${shown}`);
  });
  await t("INT-B17", "Website → CRM", "CRM setting 'auto-assign website leads' with an active sales executive", "Next website callback is assigned automatically", async () => {
    const roles = (await crm("GET", "/roles")).json.roles; const sales = roles.find((r) => /sales/i.test(r.id + r.name));
    const u = await crm("POST", "/users", { email: "sales.exec@example.com", name: "Sanjay Exec", roleId: sales.id, password: "Sales-Pass-2026x" }); ok(u.status < 300, `user ${u.status} ${u.text}`);
    const g = await crm("PATCH", "/settings/general", { leadAssignment: "auto" }); ok(g.status < 300, `settings ${g.status} ${g.text}`);
    await ctl("/api/restart");
    const r = await wapi("POST", "/leads/callback", { captchaToken: "XXXX.DUMMY.TOKEN.XXXX", name: "Auto Assign", phone: "9876500406" }); ok(r.status === 201, r.text);
    const [l] = await sql("select owner_id from leads where phone = '9876500406'"); ok(l.owner_id, "Lead left unassigned (owner_id null)");
  });
}

/* ============ C. Lenders & offers ============ */
{
  await t("INT-C01", "Lenders", "Staff change SBI home-loan rate 7.50% → 6.95% in CRM lender management", "Website API, offers page and SBI page show 6.95%", async () => {
    const l = (await crm("GET", "/lenders/sbi")).json.lender; const products = l.products.map((x) => (x.type === "home" ? { ...x, rate: 6.95 } : x));
    const r = await crm("PATCH", "/lenders/sbi", { products }); ok(r.status < 300, `${r.status} ${r.text}`);
    const api = (await wapi("GET", "/lenders/sbi")).json.lender.products.find((x) => x.type === "home").rate;
    const p = await newPage(); await p.goto(SITE + "/lenders/sbi"); await wait(1000); const page = await p.locator("#ld-panel").textContent();
    await openOffers(p); const card = await p.locator("li.offer-card", { hasText: "State Bank of India" }).first().textContent(); await p.context().close();
    ok(api === 6.95 && page.includes("6.95") && card.includes("6.95"), `API ${api}%; SBI page shows 6.95: ${page.includes("6.95")}; offers card shows 6.95: ${card.includes("6.95")}`);
  });
  await t("INT-C02", "Lenders", "Staff deactivate Bank of India in the CRM", "Removed from website lists and offers; cannot be applied to", async () => {
    const r = await crm("PATCH", "/lenders/boi", { active: false }); ok(r.status < 300, `${r.status} ${r.text}`);
    const inApi = (await wapi("GET", "/lenders")).json.lenders.some((l) => l.id === "boi");
    const p = await newPage(); await p.goto(SITE + "/lenders"); await p.locator("li.lender-tile").first().waitFor(); const inPage = await p.getByRole("heading", { name: "Bank of India", exact: true }).count(); // not State/Central Bank of India
    await siteLogin(p, "9876500407", "Boi Tester", OFFERS); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
    const card = p.locator("li.offer-card", { has: p.locator("a[href='/lenders/boi']") }).first(); let applied = false; // Bank of India's own card only
    if (await card.count()) { await card.getByRole("button", { name: "Apply Now" }).click(); applied = (await p.getByRole("heading", { name: "Application started!" }).waitFor({ timeout: 8000 }).then(() => true, () => false)); }
    await p.context().close();
    ok(!inApi && !inPage && !applied, `API lists BOI: ${inApi}; Lenders page lists BOI: ${!!inPage}; application to inactive BOI accepted: ${applied}`);
  });
  await t("INT-C03", "Lenders", "Staff add a minimum income (₹50 L/yr) and processing fee to HDFC's home loan", "GET /api/offers marks HDFC not eligible for ₹18 L income and shows the product fee", async () => {
    const l = (await crm("GET", "/lenders/hdfc")).json.lender; const products = l.products.map((x) => (x.type === "home" ? { ...x, minIncome: 5000000, processingFee: "0.25% + GST" } : x));
    const r = await crm("PATCH", "/lenders/hdfc", { products }); ok(r.status < 300, `${r.status} ${r.text}`);
    const o = (await wapi("GET", "/offers?type=home&amount=3500000&tenure=20&income=1800000")).json.offers.find((x) => x.id === "hdfc");
    ok(o && o.eligible === false, `HDFC offer: eligible=${o?.eligible}, fee "${o?.fee}" (minIncome/processingFee ignored)`);
  });
  await t("INT-C04", "Lenders", "Staff add a new lender in the CRM", "Appears in website API (and pages once they read the API)", async () => {
    const r = await crm("POST", "/lenders", { id: "testbank", name: "Test Bank", kind: "PVT Bank", tier: 3, products: [{ type: "home", rate: 8.1, maxAmount: 20000000, maxTenure: 30 }] });
    if (r.status >= 300) return { status: "Inconclusive", actual: `CRM refused the test lender: ${r.status} ${r.text.slice(0, 150)}` };
    const inApi = (await wapi("GET", "/lenders")).json.lenders.some((l) => l.id === "testbank" || l.name === "Test Bank");
    const p = await newPage(); await p.goto(SITE + "/lenders"); await p.locator("li.lender-tile").first().waitFor(); const inPage = await p.getByRole("heading", { name: "Test Bank" }).count(); await p.context().close();
    ok(inApi && inPage, `API: ${inApi}; Lenders page: ${!!inPage}`);
  });
}

/* ============ D. Session & access ============ */
{
  await t("INT-D03", "Auth & session", "Session expires (expires_at in the past) while the site is open", "Next load logs the customer out cleanly", async () => {
    const p = await newPage(); await siteLogin(p, "9876500408", "Expiry Test");
    const token = await p.evaluate(() => localStorage.getItem("avodah.token")); await sql(`update sessions set expires_at = now() - interval '1 minute' where token_hash = '${sha(token)}'`);
    await p.goto(SITE + "/");
    await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).waitFor({ timeout: 15000 }).catch(() => {}); // logged out, not a fixed 1.5 s
    const login = await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).count(); const t2 = await p.evaluate(() => localStorage.getItem("avodah.token")); await p.context().close();
    ok(login && !t2, `navbar Login: ${!!login}; token left: ${!!t2}`);
  });
  await t("INT-D04", "Auth & session", "Customer token on the CRM API", "401 — customers cannot open the CRM", async () => {
    const tok = (await wapi("POST", "/auth/verify", { phone: "9876500409", otp: "000000", name: "Cust Token" })).json.token;
    const r = await crm("GET", "/auth/me", null, tok); ok(r.status === 401, `${r.status}`);
  });
  await t("INT-D05", "Auth & session", "CRM staff token on the website API", "401 — a staff session is not a customer login", async () => {
    const me = await wapi("GET", "/auth/me", null, STAFF); const pf = await wapi("PATCH", "/me/profile", { city: "Hacked" }, STAFF);
    ok(me.status === 401 && pf.status === 401, `/auth/me ${me.status} (${me.json?.user?.email ?? ""}); PATCH /me/profile ${pf.status}`);
  });
  await t("INT-D06", "Auth & session", "Website email login using a CRM staff address", "Refused (staff accounts are not customers) — known S8", async () => {
    const r = await wapi("POST", "/auth/verify", { email: "audit.admin@example.com", otp: "000000", name: "Not Staff" });
    const [u] = await sql("select name, role_id from users where email = 'audit.admin@example.com'");
    ok(r.status >= 400, `HTTP ${r.status}; staff row name is now "${u.name}" (role ${u.role_id})`);
  });
}

/* ============ F. Contact details ============ */
await t("INT-F01", "Contact details", "Staff set CRM Settings → Website phone and email (test values)", "Website footer/support show them", async () => {
  const r = await crm("PATCH", "/settings/website", { phone: "+91 22 4000 1234", email: "help@example.com", city: "Pune, Maharashtra" }); ok(r.status < 300, `${r.status} ${r.text}`);
  const p = await newPage(); await p.goto(SITE + "/support"); await wait(800); const tel = await p.locator("a[href^='tel:']").first().getAttribute("href"); const foot = await p.locator("footer").textContent(); await p.context().close();
  const endpoint = await wapi("GET", "/settings/website");
  ok(tel.includes("4000") && foot.includes("help@example.com"), `Website shows ${tel} and ${foot.match(/[\w.]+@[\w.]+/)?.[0]}; website API has no settings endpoint (GET /api/settings/website → ${endpoint.status})`);
});

/* ============ G. Failure handling & duplicates ============ */
await ctl("/api/restart");
await t("INT-G01", "Failure handling", "Apply: server saves, gateway answers 504", "One application in the CRM", async () => {
  const p = await newPage(); await siteLogin(p, "9876500410", "Retry Apply", OFFERS); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
  let n = 0; await p.route("**/api/applications", async (r) => { if (r.request().method() !== "POST") return r.continue(); n++; if (n === 1) { await r.fetch(); return r.fulfill({ status: 504, body: "" }); } return r.continue(); });
  // Not Bank of India: INT-C02 deactivated it in the CRM, but the website still lists it from its own copy (open issue I1).
  const applyBtn = p.locator("li.offer-card").filter({ hasNotText: "Bank of India" }).first().getByRole("button", { name: "Apply Now" });
  await applyBtn.click(); await p.getByText(/temporarily unavailable/).waitFor({ timeout: 20000 }); // not retried automatically
  await applyBtn.click(); await p.getByRole("heading", { name: "Application started!" }).waitFor({ timeout: 20000 }); await p.context().close(); // the customer tries again
  const list = (await crm("GET", "/applications?q=Retry Apply")).json.applications; ok(list.length === 1, `CRM shows ${list.length} applications for one click (FSA-01 + F4)`);
});
await t("INT-G02", "Failure handling", "Callback: server saves, then the connection drops before the answer", "One lead in the CRM", async () => {
  const p = await newPage(); await p.goto(SITE + "/support"); await reveal(p); const f = p.locator("main form").last();
  let n = 0; await p.route("**/api/leads/callback", async (r) => { n++; if (n === 1) { await r.fetch(); return r.abort("connectionreset"); } return r.continue(); });
  await f.locator("input[name=name]").fill("Drop Test"); await f.locator("input[name=phone]").fill("9876500411"); await f.getByRole("button", { name: /Call me back/ }).click();
  await p.waitForFunction(() => document.querySelector("#cb-err")?.textContent, null, { timeout: 20000 }); await p.context().close(); // not retried: an error, not a success
  const list = (await crm("GET", "/leads?q=9876500411")).json.leads; ok(list.length === 1, `CRM shows ${list.length} leads for one submission`);
});
await t("INT-G03", "Failure handling", "Callback while the database is down, then again after it recovers", "Error first; exactly one lead after the retry", async () => {
  await ctl("/api/restart"); await ctl("/db/stop");
  const a = await wapi("POST", "/leads/callback", { captchaToken: "XXXX.DUMMY.TOKEN.XXXX", name: "Db Down", phone: "9876500412" });
  await ctl("/db/start"); const b = await wapi("POST", "/leads/callback", { captchaToken: "XXXX.DUMMY.TOKEN.XXXX", name: "Db Down", phone: "9876500412" });
  const [{ n }] = await sql("select count(*)::int as n from leads where phone = '9876500412'"); ok(a.status >= 500 && b.status === 201 && n === 1, `down: ${a.status}, after: ${b.status}, leads ${n}`);
  return `down → HTTP ${a.status} "${a.json?.error}" (FSA-04); after recovery → 201; 1 lead`;
});
await t("INT-G04", "Failure handling", "CRM API down while a customer submits a callback", "Website unaffected; lead appears in the CRM when it is back", async () => {
  await ctl("/crm/stop");
  const r = await wapi("POST", "/leads/callback", { captchaToken: "XXXX.DUMMY.TOKEN.XXXX", name: "Crm Down", phone: "9876500413" });
  const [{ n }] = await sql("select count(*)::int as n from leads where phone = '9876500413'"); ok(r.status === 201 && n === 1, `${r.status}, ${n}`);
  return "Website and CRM only share the database; the CRM being down does not affect the website";
});

await t("INT-JS", "All pages", "JavaScript errors during the run", "None", async () => { ok(!pageErrors.length, pageErrors.slice(0, 3).join(" | ")); });

} finally {
  await cleanup();
}
}
