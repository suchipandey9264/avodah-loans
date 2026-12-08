// Prompt 3 — forms, search and frontend error-handling checks (website UI).
// Ported from the audit's scratchpad suite (forms.mjs); the checks themselves are unchanged.
// Runs on a throwaway in-memory PostgreSQL (see harness.js) — never Neon, never backend/.env.
// Checks listed in TODO demonstrate issues that are still open: they run and report as TODO until fixed.
import { test } from "node:test";
import { createHash } from "node:crypto";
import { CAPTCHA, NEEDS_CRM, captchaOn, makeCheck, ok, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startPreview, startSite } from "./site.js";

const TODO = {
};
const OFFLINE = "captcha check needs Cloudflare's test service (TEST_CAPTCHA=off)";
const SKIP_IF_OFFLINE = captchaOn ? {} : Object.fromEntries([].map((id) => [id, OFFLINE]));
const SUITE_SKIP = NEEDS_CRM || NEEDS_BROWSER;

if (SUITE_SKIP) test("Prompt 3 — forms, search and frontend error-handling checks (website UI)", { skip: SUITE_SKIP }, () => {});
else {
const stack = await startStack({ crm: false });
const site = await startSite(stack.apiPort);
const browser = await launchBrowser();
const preview = await startPreview(stack.apiPort);
// Explicit cleanup in finally: a top-level after() would run as soon as the first awaited test finishes,
// and an error outside a check must still close Chrome/Vite/servers, or the file never ends.
const cleanup = async () => {
  await within(browser.close());
  await within(site.close());
  await within(preview.close());
  await stack.stop();
  setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
};
try {
const BASE = site.url, SITE = BASE, PROD = preview.url;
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

const count = async (where) => (await sql(`select count(*)::int as n from leads where ${where}`))[0].n;
const errors = [];
async function newPage(w = 1440) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  p.setDefaultTimeout(15000);
  return p;
}
async function reveal(p) { for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 600); await wait(40); } await wait(900); }
async function support(p) { await p.goto(BASE + "/support"); await reveal(p); return p.locator("main form").last(); }
async function login(p, phone, name = "Test User", next = "/dashboard") {
  await p.goto(`${BASE}/login?next=${encodeURIComponent(next)}`);
  await p.fill("#l-name", name); await p.fill("#l-contact", phone);
  await p.getByRole("button", { name: /Send OTP/ }).click();
  await p.getByRole("button", { name: "Fill it" }).click();
  await p.getByRole("button", { name: /Verify & continue/ }).click();
  await p.waitForURL((u) => !u.pathname.startsWith("/login"));
}
const OFFERS = "/offers?type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000";
async function openOffers(p) { await p.goto(BASE + OFFERS); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 }); }

await ctl("/api/otp-demo/on");

/* ================= Callback form ================= */
{
  const p = await newPage();
  let f = await support(p);
  await t("UF01", "Callback form (Support)", "Submit empty", "'Please tell us your name.'", async () => { await f.getByRole("button", { name: /Call me back/ }).click(); const m = await f.locator("#cb-err").textContent(); ok(/name/i.test(m), m); });
  await t("UF02", "Callback form", "Name only", "Phone error", async () => { await f.locator("input[name=name]").fill("Ravi Kumar"); await f.getByRole("button", { name: /Call me back/ }).click(); ok(/mobile/i.test(await f.locator("#cb-err").textContent()), "no phone error"); });
  await t("UF03", "Callback form", "Accented name 'José Fernandes' + '+91 98765 00101'", "Accepted; phone saved as 10 digits", async () => {
    await f.locator("input[name=name]").fill("José Fernandes"); await f.locator("input[name=phone]").fill("+91 98765 00101");
    await f.getByRole("button", { name: /Call me back/ }).click();
    await p.getByText(/will call you shortly/).waitFor();
    const [r] = await sql("select name, phone from leads where phone = '9876500101'"); ok(r?.name === "José Fernandes", JSON.stringify(r));
  });
  await t("UF04", "Callback form", "Double-click the submit button", "One lead", async () => {
    f = await support(p);
    await f.locator("input[name=name]").fill("Double Click"); await f.locator("input[name=phone]").fill("9876500102");
    await f.getByRole("button", { name: /Call me back/ }).dblclick();
    await p.getByText(/will call you shortly/).waitFor(); await wait(800);
    const n = await count("phone = '9876500102'"); ok(n === 1, `${n} leads`);
  });
  await t("UF05", "Callback form", "Loading state while the request is in flight", "Button disabled, shows 'Sending…'", async () => {
    f = await support(p);
    await p.route("**/api/leads/callback", async (r) => { await wait(1500); await r.continue(); });
    await f.locator("input[name=name]").fill("Slow Net"); await f.locator("input[name=phone]").fill("9876500103");
    await f.getByRole("button", { name: /Call me back/ }).click(); await wait(300);
    const b = f.locator("button[type=submit]"); ok((await b.textContent()).includes("Sending") && (await b.isDisabled()), `"${await b.textContent()}"`);
    await p.getByText(/will call you shortly/).waitFor(); await p.unroute("**/api/leads/callback");
  });
  await ctl("/api/restart");
  await t("UF06", "Callback form", "Server rejects the phone (field error)", "Server message shown; button usable again", async () => {
    f = await support(p);
    await p.route("**/api/leads/callback", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Bad", fields: { phone: "Server says: wrong number" } }) }));
    await f.locator("input[name=name]").fill("Ravi Kumar"); await f.locator("input[name=phone]").fill("9876500104");
    await f.getByRole("button", { name: /Call me back/ }).click(); await wait(500);
    ok((await f.locator("#cb-err").textContent()).includes("Server says"), "message not shown"); ok(await f.locator("button[type=submit]").isEnabled(), "button stuck");
    await p.unroute("**/api/leads/callback");
  });
  await t("UF07", "Callback form", "Request hangs (server never answers)", "Times out with a message within ~15 s", async () => {
    f = await support(p);
    await p.route("**/api/leads/callback", () => {}); // never answered
    await f.locator("input[name=name]").fill("Ravi Kumar"); await f.locator("input[name=phone]").fill("9876500105");
    await f.getByRole("button", { name: /Call me back/ }).click(); await wait(16500); // the 15 s limit, plus time to render
    const txt = (await f.locator("button[type=submit]").textContent()).trim(); const msg = (await f.locator("#cb-err").textContent()).trim();
    await p.unroute("**/api/leads/callback");
    ok(!txt.includes("Sending") && msg, `after 15 s: button "${txt}", message "${msg}"`);
  });
  await t("UF08", "Callback form / api.js", "Gateway timeout (504) after the server already saved the lead", "No duplicate lead", async () => {
    await p.close(); const q = await newPage(); f = await support(q);
    let n = 0;
    await q.route("**/api/leads/callback", async (r) => { n++; if (n === 1) { await r.fetch(); return r.fulfill({ status: 504, body: "" }); } return r.continue(); });
    await f.locator("input[name=name]").fill("Retry Case"); await f.locator("input[name=phone]").fill("9876500106");
    await f.getByRole("button", { name: /Call me back/ }).click();
    await q.waitForFunction(() => document.querySelector("#cb-err")?.textContent, null, { timeout: 20000 }); await wait(500); // not retried: an error, not a success
    const rows = await count("phone = '9876500106'"); await q.context().close();
    ok(rows === 1, `${rows} leads saved (the POST was retried after the 504)`);
  });
}

/* ================= Credit report form ================= */
await ctl("/api/restart");
{
  const p = await newPage();
  await p.goto(BASE + "/credit-score"); await wait(1200);
  await t("UF09", "Credit report form", "Lower-case PAN 'abcde1234f'", "Accepted; stored upper-case", async () => {
    await p.fill("input[name=name]", "Priya Shah"); await p.fill("input[name=phone]", "9876500111"); await p.fill("input[name=pan]", "abcde1234f");
    await p.locator("input[name=consent]").check(); await p.getByRole("button", { name: /Get my free report/ }).click();
    await p.getByText("Request received").waitFor();
    const [r] = await sql("select details from leads where phone = '9876500111'"); ok(r.details.pan === "ABCDE1234F", r.details.pan);
  });
  await t("UF10", "Credit report form", "Double-click submit", "One lead", async () => {
    await p.goto(BASE + "/credit-score"); await wait(1200);
    await p.fill("input[name=name]", "Priya Shah"); await p.fill("input[name=phone]", "9876500112"); await p.fill("input[name=pan]", "ABCDE1234F");
    await p.locator("input[name=consent]").check(); await p.getByRole("button", { name: /Get my free report/ }).dblclick();
    await p.getByText("Request received").waitFor(); await wait(800);
    const n = await count("phone = '9876500112'"); ok(n === 1, `${n} leads`);
  });
  await t("UF11", "Credit report form", "After success", "Form replaced by confirmation (no accidental resubmit)", async () => { ok((await p.locator("input[name=pan]").count()) === 0, "form still shown"); });
  await p.context().close();
}

/* ================= Login ================= */
await ctl("/api/restart");
{
  const p = await newPage();
  await p.goto(BASE + "/login");
  await t("UF12", "Login form", "Type name 'José D'Souza'", "Kept as typed (other forms accept accented names)", async () => { await p.fill("#l-name", ""); await p.locator("#l-name").pressSequentially("José D'Souza"); const v = await p.inputValue("#l-name"); ok(v === "José D'Souza", `Field shows "${v}"`); });
  await t("UF12b", "Login form", "Type 'अनिल कुमार', 'முருகன்', then 'Asha3 Rao!<'", "Indic names kept as typed; digits and symbols dropped → 'Asha Rao' (FSA-21)", async () => {
    const got = []; for (const v of ["अनिल कुमार", "முருகன்", "Asha3 Rao!<"]) { await p.fill("#l-name", ""); await p.locator("#l-name").pressSequentially(v); got.push(await p.inputValue("#l-name")); }
    ok(got[0] === "अनिल कुमार" && got[1] === "முருகன்" && got[2] === "Asha Rao", got.join(" | "));
  });
  await t("UF13", "Login form", "Paste '+91 98765-43210' in mobile", "Normalised to 9876543210", async () => { await p.fill("#l-contact", "+91 98765-43210"); ok((await p.inputValue("#l-contact")) === "9876543210", await p.inputValue("#l-contact")); });
  await t("UF14", "Login form", "Email ' Name@Example.com ' sent to API", "Spaces removed, lower-cased", async () => {
    await p.getByRole("radio", { name: /Email address/ }).click(); await p.fill("#l-name", "Asha Rao"); await p.fill("#l-contact", " Name@Example.com ");
    const [req] = await Promise.all([p.waitForRequest("**/api/auth/otp"), p.getByRole("button", { name: /Send OTP/ }).click()]);
    const body = JSON.parse(req.postData()); ok(body.email === "name@example.com", body.email);
  });
  await p.context().close();
}
await ctl("/api/restart");
{
  const p = await newPage();
  await t("UF15", "Login form", "Double-click 'Send OTP'", "One code request", async () => {
    let n = 0; p.on("request", (r) => { if (r.url().endsWith("/api/auth/otp")) n++; });
    await p.goto(BASE + "/login"); await p.fill("#l-name", "Asha Rao"); await p.fill("#l-contact", "9876500121");
    await p.getByRole("button", { name: /Send OTP/ }).dblclick(); await p.getByText(/Demo mode/).waitFor(); await wait(500);
    ok(n === 1, `${n} requests`);
  });
  await p.context().close();
}
await ctl("/api/otp-demo/off");
{
  const p = await newPage();
  await t("UF16", "Login form (real code check)", "Wrong code, then the right code", "'Incorrect code' shown; right code logs in", async () => {
    await p.goto(BASE + "/login"); await p.fill("#l-name", "Real Code"); await p.fill("#l-contact", "9876500122");
    await p.getByRole("button", { name: /Send OTP/ }).click(); await p.getByRole("heading", { name: /Verify your mobile/ }).waitFor();
    await sql(`update otps set code_hash = '${sha("246810")}' where identifier = '9876500122'`);
    await p.locator(".otp-box").first().fill("135791"); await p.getByRole("button", { name: /Verify & continue/ }).click();
    await p.getByText("Incorrect code").waitFor();
    await p.locator(".otp-box").first().fill("246810"); await p.getByRole("button", { name: /Verify & continue/ }).click();
    await p.waitForURL(/\/dashboard/);
  });
  await p.context().close();
}
await ctl("/api/otp-demo/on");
{
  const p = await newPage();
  await t("UF17", "Login page", "Open /login while already logged in", "Sent to the dashboard (or told you're logged in)", async () => {
    await login(p, "9876500123", "Asha Rao"); await p.goto(BASE + "/login"); await p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 5000 }).catch(() => {});
    ok(!p.url().includes("/login") || (await p.getByText(/already logged in/i).count()), "Login form shown again to a logged-in user");
  });
  await t("UF17b", "Login page", "Logged in; open /login?next=/support, then /login with no next", "Sent to /support, then to /dashboard", async () => {
    const got = [];
    for (const q of ["?next=" + encodeURIComponent("/support"), ""]) { await p.goto(BASE + "/login" + q); await p.waitForURL((u) => !u.pathname.startsWith("/login")).catch(() => {}); got.push(new URL(p.url()).pathname); }
    ok(got[0] === "/support" && got[1] === "/dashboard", got.join(" , "));
  });
  await p.context().close();
}
{
  const p = await newPage();
  await t("UF12c", "Login", "Log in as a new customer named 'அருண் குமார்' (Tamil)", "Logged in; name stored exactly as typed (FSA-21)", async () => {
    await login(p, "9876500124", "அருண் குமார்"); const [u] = await sql("select name from users where phone = '9876500124'");
    ok(u?.name === "அருண் குமார்", `stored "${u?.name}"`);
  });
  await p.context().close();
}
{
  const p = await newPage();
  await t("UF18", "Login (production build)", "API down → Send OTP", "Clear error, no offline demo login", async () => {
    await ctl("/api/stop");
    await p.goto(PROD + "/login"); await p.fill("#l-name", "Asha Rao"); await p.fill("#l-contact", "9876500124");
    await p.getByRole("button", { name: /Send OTP/ }).click();
    await p.locator("#l-contact-msg").filter({ hasText: /unavailable|try again/i }).waitFor({ timeout: 25000 });
    const step2 = await p.getByRole("heading", { name: /Verify your/ }).count(); await ctl("/api/start");
    ok(!step2, "Moved to the code step");
    return `Message: "${(await p.locator("#l-contact-msg").textContent()).trim()}"`;
  });
  await p.context().close();
}

/* ================= Dashboard forms ================= */
await ctl("/api/restart");
{
  const p = await newPage();
  await login(p, "9876500131", "Asha Rao", "/dashboard?tab=profile");
  // B-4: CRM staff own the name, so the website shows it read-only — screen and server can't disagree on it.
  await t("UF19", "Dashboard › Personal details", "Try to change the full name to 'R2D2'", "Name can't be edited here; screen and server agree", async () => {
    const field = p.getByLabel("Full name");
    ok(await field.evaluate((e) => e.readOnly && !e.name), "name field is editable or submitted with the form");
    await p.fill("input[name=city]", "Pune"); await p.getByRole("button", { name: "Save personal details" }).click(); await p.getByText("Personal details saved").waitFor();
    const [u] = await sql("select name, profile from users where phone = '9876500131'"); const hi = await p.getByRole("heading", { level: 1 }).textContent();
    ok(u.name === "Asha Rao" && hi.includes("Asha") && (await field.inputValue()) === "Asha Rao" && !("name" in u.profile), `Screen says "${hi}", server keeps "${u.name}", profile ${JSON.stringify(u.profile)}`);
  });
  await t("UF20", "Dashboard › Personal details", "Email 'a@b' for a phone user", "Rejected in the form, like the server does", async () => {
    await p.goto(BASE + "/dashboard?tab=profile"); await p.fill("input[name=email]", "a@b");
    const [resp] = await Promise.all([p.waitForResponse("**/api/me/profile").catch(() => null), p.getByRole("button", { name: "Save personal details" }).click()]);
    ok(!resp, `Browser let it through; server answered ${resp?.status()}`);
  });
  await t("UF21", "Dashboard › Personal details", "Save while the server is slow (2.5 s)", "'Saved' shown only after the server confirms", async () => {
    await p.goto(BASE + "/dashboard?tab=profile");
    await p.route("**/api/me/profile", async (r) => { await wait(2500); await r.continue(); });
    await p.fill("input[name=city]", "Nagpur"); await p.getByRole("button", { name: "Save personal details" }).click(); await wait(400);
    const early = await p.getByText("Personal details saved").isVisible(); await wait(2600); await p.unroute("**/api/me/profile");
    ok(!early, "'Personal details saved' shown before the server answered");
  });
  await t("UF22", "Dashboard › Personal details", "Date of birth in the future", "Blocked by the form", async () => {
    await p.goto(BASE + "/dashboard?tab=profile"); await p.fill("input[name=dob]", "2099-01-01");
    ok(!(await p.locator("input[name=dob]").evaluate((e) => e.checkValidity())), "accepted");
  });
  await t("UF23", "Dashboard › Employment", "Save with only the employment type picked", "Saved (no required fields) — business rule to confirm", async () => {
    await p.goto(BASE + "/dashboard?tab=employment"); await p.getByRole("radio", { name: /^Freelancer/ }).click();
    await p.getByRole("button", { name: "Save employment details" }).click(); await p.getByText("Employment details saved").waitFor();
    return "Saved with no income or details — confirm whether any field should be required";
  });
  await t("UF24", "Dashboard › Documents", "Valid PDF whose browser file type is blank (common on some phones)", "Accepted (server checks the real content)", async () => {
    await p.goto(BASE + "/dashboard?tab=documents");
    await p.getByLabel("Upload pan card").setInputFiles({ name: "scan.pdf", mimeType: "", buffer: Buffer.from("%PDF-1.4\n%test\n") });
    await wait(1200); const err = await p.locator("[role=alert]").count();
    ok(!err && (await p.getByText("scan.pdf").count()), `Refused in the browser: "${err ? (await p.locator("[role=alert]").first().textContent()).trim() : ""}"`);
  });
  await t("UF25", "Dashboard › Documents", "6 MB image", "Refused before upload with a clear message", async () => {
    await p.goto(BASE + "/dashboard?tab=documents");
    await p.getByLabel("Upload aadhaar").setInputFiles({ name: "big.png", mimeType: "image/png", buffer: Buffer.alloc(6 * 1024 * 1024) });
    await p.getByText(/big\.png: only PDF, JPG or PNG files up to 5 MB/).waitFor();
  });
  await t("UF26", "Dashboard › Documents", "Three files, one is a .txt", "Nothing uploaded; the bad file is named", async () => {
    const png = Buffer.from("89504E470D0A1A0A0000000D4948445200000001000000010806000000", "hex");
    await p.getByLabel("Upload photograph").setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: png }, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") }, { name: "b.png", mimeType: "image/png", buffer: png }]);
    await p.getByText(/notes\.txt: only PDF/).waitFor(); ok((await p.getByText("a.png").count()) === 0, "a.png was uploaded");
  });
  await p.context().close();
}

/* ================= Search & details forms ================= */
{
  const p = await newPage();
  await t("UF27", "Search › Details", "Amount above the maximum (₹11 Cr home loan)", "Range error", async () => { await p.goto(BASE + "/search?type=home&emp=salaried"); await p.fill("#f-amount", "110000000"); await p.locator("#f-pincode").click(); ok(/between/.test(await p.locator("#f-amount-help").textContent()), "no error"); });
  await t("UF28", "Search › Details", "Annual income ₹99,999", "'minimum ₹1,00,000' error", async () => { await p.fill("#f-income", "99999"); await p.locator("#f-pincode").click(); ok(/1,00,000/.test(await p.locator("#f-income-help").textContent()), "no error"); });
  await t("UF29", "Search › Details", "Pincode typed with letters 'AB4000C01'", "Only digits kept → 400001", async () => { await p.fill("#f-pincode", "AB4000C01"); ok((await p.inputValue("#f-pincode")) === "400001", await p.inputValue("#f-pincode")); });
  await t("UF29b", "Search › Details", "Pincode pasted as '400 001'; then '4000011'", "Both kept as six digits → 400001", async () => { const got = []; for (const v of ["400 001", "4000011"]) { await p.fill("#f-pincode", ""); await p.fill("#f-pincode", v); got.push(await p.inputValue("#f-pincode")); } ok(got.every((v) => v === "400001"), got.join(" / ")); });
  await t("UF30", "Search", "Link with an unknown loan type (?type=bogus)", "Loan-type step (ask again), not a silent switch to Home Loan", async () => { await p.goto(BASE + "/search?type=bogus"); await p.getByRole("heading", { name: /What kind of loan/ }).waitFor({ timeout: 5000 }).catch(() => {}); ok(await p.getByRole("heading", { name: /What kind of loan/ }).count(), `Shows: "${(await p.locator("main h1").first().textContent()).trim()}"`); });
  await t("UF30b", "Search", "Link with a valid loan type (?type=car)", "Car loan kept; loan-type step skipped", async () => { await p.goto(BASE + "/search?type=car"); const picked = p.locator("[aria-label='Switch loan type'] button[aria-pressed='true']"); await picked.waitFor(); const asks = await p.getByRole("heading", { name: /What kind of loan/ }).count(); const label = (await picked.textContent()).trim(); ok(!asks && (await picked.count()) === 1 && /car/i.test(label) && /type=car/.test(p.url()), `asks type: ${asks}; picked "${label}"; ${p.url()}`); });
  await t("UF31", "Home › Hero search", "Income with letters; then empty income", "Digits only; no income in the URL when empty", async () => {
    await p.goto(BASE); await p.locator("form.hero-search input").fill("5a0b000"); ok((await p.locator("form.hero-search input").inputValue()).replace(/\D/g, "") === "50000", "letters kept");
    await p.locator("form.hero-search input").fill(""); await p.locator("form.hero-search").getByRole("button", { name: /Search Loan/ }).click(); await p.waitForURL(/\/search/); ok(!new URL(p.url()).searchParams.has("income"), p.url());
  });

  /* Lenders search */
  const lenders = async (q) => { await p.getByLabel("Search lenders").fill(q); await wait(250); return (await p.locator("main ul li.lender-tile h2").allTextContents()); };
  await p.goto(BASE + "/lenders"); await p.locator("main ul li.lender-tile").first().waitFor(); // the list loads from the API (Phase 3.1)
  await t("US01", "Lenders search", "'SBI'", "State Bank of India", async () => { const r = await lenders("SBI"); ok(r.includes("State Bank of India"), `Results: ${r.join(", ") || "none"}`); });
  await t("US02", "Lenders search", "'PNB', 'BoB', 'BOI'", "Each finds its bank", async () => { const miss = []; for (const [q, n] of [["PNB", "Punjab National Bank"], ["BoB", "Bank of Baroda"], ["BOI", "Bank of India"]]) if (!(await lenders(q)).includes(n)) miss.push(q); ok(!miss.length, `No result for: ${miss.join(", ")}`); });
  await t("US03", "Lenders search", "Registered name 'Industrial Development'", "IDBI Bank", async () => { const r = await lenders("Industrial Development"); ok(r.includes("IDBI Bank"), `Results: ${r.join(", ") || "none"}`); });
  await t("US04", "Lenders search", "'  hdfc  ' (spaces)", "HDFC Bank", async () => { ok((await lenders("  hdfc  ")).includes("HDFC Bank"), "not trimmed"); });
  await t("US05", "Lenders search", "Special characters '(*'", "No crash; empty state", async () => { await lenders("(*"); await p.getByText(/No lender matches/).waitFor(); });
  await t("US06", "Lenders search", "Kind 'HFC' + search 'sbi'", "Empty state that mentions the active filter", async () => {
    await lenders(""); await p.getByRole("button", { name: /^HFC/ }).click(); await lenders("sbi");
    const m = (await p.getByText(/No lender matches/).textContent()).trim(); ok(/HFC/.test(m), `Message: "${m}" (SBI exists under All)`);
  });
  await t("US06b", "Lenders search", "Empty HFC + 'sbi' → 'Search all lenders'", "Filter cleared to All, search kept, SBI shown", async () => {
    await p.getByRole("button", { name: "Search all lenders" }).click(); await wait(250);
    const all = await p.getByRole("button", { name: /^All/ }).getAttribute("aria-pressed"); const names = await p.locator("main ul li.lender-tile h2").allTextContents();
    ok(all === "true" && (await p.getByLabel("Search lenders").inputValue()) === "sbi" && names.includes("State Bank of India"), `All pressed: ${all}; results: ${names.join(", ") || "none"}`);
  });
  await t("US07", "Lenders filters", "Pick PSU Bank, open a lender, press Back", "PSU Bank filter still applied", async () => {
    await lenders(""); await p.getByRole("button", { name: /^PSU Bank/ }).click(); await p.locator("main ul li.lender-tile a").first().click();
    await p.waitForURL(/\/lenders\/.+/); await p.goBack(); await p.waitForURL(/\/lenders$/); await wait(600);
    ok((await p.getByRole("button", { name: /^PSU Bank/ }).getAttribute("aria-pressed")) === "true", "Filter reset to All");
  });

  /* Offers search / filters / sort */
  await openOffers(p);
  await t("US08", "Offers › Lender filter search", "'SBI'", "State Bank of India listed", async () => { await p.locator("aside input[type=search]").fill("SBI"); await wait(300); const names = await p.locator("aside label span.font-semibold").allTextContents(); ok(names.some((n) => n.includes("State Bank")), `Results: ${names.join(", ") || "none"}`); });
  await t("US09", "Offers › Combined filters", "Rate ≤ 9% + PSU Bank + Likely eligible", "Every card meets all three", async () => {
    await p.locator("aside input[type=search]").fill("");
    await p.locator("aside").getByRole("radio", { name: /Up to 9%/ }).click(); await p.locator("aside label", { hasText: "PSU Bank" }).click(); await p.getByRole("button", { name: /Likely eligible/ }).click(); await wait(400);
    const cards = await p.locator("li.offer-card").evaluateAll((els) => els.map((e) => ({ psu: e.textContent.includes("PSU Bank"), elig: e.textContent.includes("High approval"), rate: parseFloat(e.querySelector("dd.text-brand-700").textContent) })));
    ok(cards.length && cards.every((c) => c.psu && c.elig && c.rate <= 9), JSON.stringify(cards.slice(0, 3))); return `${cards.length} offers`;
  });
  await t("US10", "Offers › State", "Filter + sort, open a lender page, press Back", "Filters and sort still applied", async () => {
    await p.locator("select").first().selectOption("emi"); await wait(300);
    await p.locator("li.offer-card h3 a").first().click(); await p.waitForURL(/\/lenders\//); await p.goBack();
    const replay = await p.getByText(/Finding the best offers/).isVisible().catch(() => false);
    await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
    const sort = await p.locator("select").first().inputValue(); const eligible = await p.getByRole("button", { name: /Likely eligible/ }).getAttribute("aria-pressed");
    ok(sort === "emi" && eligible === "true", `After Back: sort "${sort}", likely-eligible ${eligible}${replay ? ", matching animation replayed" : ""}`);
  });
  // P4 on the production build (what customers get): the dev server's slower, double rendering made this timing depend on machine load.
  await t("O01c", "Offers (production build)", "Normal (fast) offers reply, started from the loaded search page", "Offers within 2 s of the reply — the old fixed wait alone was 2.2 s (P4)", async () => {
    const q = await newPage(); let replied = 0;
    await q.goto(`${PROD}/search?type=home&emp=salaried&amount=3500000&tenure=15&income=1800000&pincode=400001`);
    const go = q.getByRole("button", { name: /View loan offers/ }); await go.waitFor(); // app loaded and the details form ready
    q.on("response", (res) => { if (res.url().includes("/api/offers?")) replied = Date.now(); });
    await go.click();
    await q.getByRole("heading", { level: 1, name: /Home Loan Offers/ }).waitFor({ timeout: 20000 }); const lag = replied ? Date.now() - replied : null;
    await q.context().close();
    ok(lag !== null && lag < 2000, `offers shown ${lag} ms after the reply`); return `${lag} ms after the reply`;
  });

  /* Support search */
  await p.goto(BASE + "/support");
  const answers = async (q) => { await p.fill("#help-search", q); await wait(300); return (await p.locator("main h2[aria-live]").textContent()).trim(); };
  await t("US11", "Support search", "'home loan documents' (words not in this order in the question)", "Finds 'What documents are required for a home loan?'", async () => { const h = await answers("home loan documents"); ok(!/No matching/.test(h), h); });
  await t("US11b", "Support search", "'home loan zzqx' (one word matches nothing)", "No matching answers (every word must match)", async () => { const h = await answers("home loan zzqx"); ok(/No matching/.test(h), h); });
  await t("US12", "Support search", "'CIBIL' vs 'cibil'", "Same results", async () => { ok((await answers("CIBIL")) .replace(/“.*”/, "") === (await answers("cibil")).replace(/“.*”/, ""), "differ"); });
  await t("US13", "Support search", "Search + category, then clear the search", "AND-combined; clearing restores the category list", async () => { await answers(""); await p.getByRole("button", { name: /Account & login/ }).click(); const a = await answers("otp"); const b = await answers(""); ok(/1 answer/.test(a) && /2 answers/.test(b), `${a} / ${b}`); });
  await t("US14", "Support search", "'<script>alert(1)</script>'", "Shown as plain text, nothing runs", async () => { let dialog = false; p.once("dialog", (d) => { dialog = true; d.dismiss(); }); const h = await answers("<script>alert(1)</script>"); ok(!dialog && h.includes("<script>"), h); });
  await p.context().close();
}

/* ================= Frontend handling of API errors ================= */
await ctl("/api/restart");
{
  const p = await newPage();
  await t("UN01", "Callback form", "API server down", "'Temporarily unavailable' message after retries", async () => {
    const f = await support(p); await ctl("/api/stop");
    await f.locator("input[name=name]").fill("Ravi Kumar"); await f.locator("input[name=phone]").fill("9876500141"); await f.getByRole("button", { name: /Call me back/ }).click();
    await f.locator("#cb-err").filter({ hasText: /temporarily unavailable/ }).waitFor({ timeout: 20000 }); await ctl("/api/start");
  });
  await t("UN02", "Callback form", "Database down", "Friendly 'try again shortly' message", async () => {
    const f = await support(p); await ctl("/db/stop");
    await f.locator("input[name=name]").fill("Ravi Kumar"); await f.locator("input[name=phone]").fill("9876500142"); await f.getByRole("button", { name: /Call me back/ }).click();
    await p.waitForFunction(() => [...document.querySelectorAll("#cb-err")].some((e) => e.textContent), null, { timeout: 25000 });
    const m = (await f.locator("#cb-err").textContent()).trim(); await ctl("/db/start");
    ok(/try again|unavailable/i.test(m), `Message: "${m}"`);
  });
  await t("UN03", "Offers › Apply", "Server error on Apply", "Toast with the message; Apply works again", async () => {
    await login(p, "9876500143", "Asha Rao", OFFERS); await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
    await p.route("**/api/applications", (r) => r.request().method() === "POST" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Something went wrong"}' }) : r.continue());
    await p.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click();
    await p.getByText("Something went wrong").waitFor(); await p.unroute("**/api/applications");
    await p.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click(); await p.getByRole("heading", { name: "Application started!" }).waitFor();
  });
  await t("UN04", "Dashboard › Documents", "List fails to load", "Alert shown; upload still possible", async () => {
    await p.route("**/api/me/documents", (r) => r.request().method() === "GET" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Something went wrong"}' }) : r.continue());
    await p.goto(BASE + "/dashboard?tab=documents"); await p.locator("[role=alert]").first().waitFor();
    ok(await p.getByLabel("Upload pan card").isEnabled(), "uploads locked"); await p.unroute("**/api/me/documents");
  });
  await p.context().close();
}

await t("UJS", "All pages", "JavaScript errors during the run", "None", async () => { ok(!errors.length, errors.slice(0, 3).join(" | ")); });

} finally {
  await cleanup();
}
}
