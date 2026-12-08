// Prompt 2 — page-by-page functional and workflow checks (website UI).
// Ported from the audit's scratchpad suite (run.mjs); the checks themselves are unchanged.
// Runs on a throwaway in-memory PostgreSQL (see harness.js) — never Neon, never backend/.env.
// Checks listed in TODO demonstrate issues that are still open: they run and report as TODO until fixed.
import { test } from "node:test";
import { createHash } from "node:crypto";
import { CAPTCHA, NEEDS_CRM, captchaOn, makeCheck, ok, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startSite } from "./site.js";

const TODO = {
  "SP03": "I4"
};
const OFFLINE = "captcha check needs Cloudflare's test service (TEST_CAPTCHA=off)";
const SKIP_IF_OFFLINE = captchaOn ? {} : Object.fromEntries([].map((id) => [id, OFFLINE]));
const SUITE_SKIP = NEEDS_CRM || NEEDS_BROWSER;

if (SUITE_SKIP) test("Prompt 2 — page-by-page functional and workflow checks (website UI)", { skip: SUITE_SKIP }, () => {});
else {
const stack = await startStack({ crm: false });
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

const pageErrors = [];
async function newPage(viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(`${page.url()} — ${e.message}`));
  page.setDefaultTimeout(15000);
  return page;
}
const OFFERS_Q = "type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000";

async function login(page, { phone, name = "Test User", next } = {}) {
  await page.goto(`${BASE}/login${next ? `?next=${encodeURIComponent(next)}` : ""}`);
  await page.fill("#l-name", name);
  await page.fill("#l-contact", phone);
  await page.getByRole("button", { name: /Send OTP/ }).click();
  await page.getByRole("button", { name: "Fill it" }).click();
  await page.getByRole("button", { name: /Verify & continue/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}
const offerCards = (page) => page.locator("li.offer-card");
async function openOffers(page, q = OFFERS_Q) {
  await page.goto(`${BASE}/offers?${q}`);
  await page.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
}
async function reveal(page) { for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 600); await wait(40); } await wait(900); }
const num = (s) => Number(String(s).replace(/[^\d.]/g, ""));

await ctl("/api/restart"); // fresh rate-limit counters
// Rerunnable: remove rows left by earlier runs (throwaway database only).
for (const t of ["timeline_events", "documents", "applications", "leads", "activities", "sessions", "otps"]) await sql(`delete from ${t}`);
await sql("delete from users where role_id is null");

/* =========================== HOME =========================== */
{
  const page = await newPage();
  await t("H01", "Home", "Home page loads", "Hero, search widget and sections render", async () => {
    await page.goto(BASE);
    await page.locator("form.hero-search").waitFor();
    ok((await page.title()).includes("AvodahLoans"), "Wrong title");
  });
  await t("H02", "Home", "Switch hero loan type to Personal Loan", "Amount list changes to personal-loan amounts", async () => {
    await page.locator("form.hero-search").getByRole("tab", { name: "Personal Loan" }).click();
    const first = await page.locator("form.hero-search select").first().locator("option").first().textContent();
    ok(first.includes("1") && first.includes("L"), `First amount option is "${first}"`);
  });
  await t("H03", "Home", "Hero 'Search Loan' with monthly income ₹50,000", "Goes to /search with type, amount, tenure, income=600000 and asks for employment", async () => {
    await page.locator("form.hero-search input").fill("50000");
    await page.locator("form.hero-search").getByRole("button", { name: /Search Loan/ }).click();
    await page.waitForURL(/\/search\?/);
    const u = new URL(page.url());
    ok(u.searchParams.get("type") === "personal" && u.searchParams.get("income") === "600000", `URL was ${u.search}`);
    await page.getByRole("heading", { name: /How are you employed/ }).waitFor();
  });
  await t("H04", "Home", "Desktop navbar links", "Banks, EMI Calculator, Credit Score, Support open their pages", async () => {
    for (const [name, path] of [["Banks", "/lenders"], ["EMI Calculator", "/emi-calculator"], ["Credit Score", "/credit-score"], ["Support & Help", "/support"]]) {
      await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name, exact: true }).click();
      await page.waitForURL((u) => u.pathname === path);
    }
  });
  await t("H05", "Home", "Loans mega-menu → Home Loan", "Opens /search?type=home", async () => {
    await page.goto(BASE);
    await page.getByRole("button", { name: /^Loans/ }).click();
    await page.locator("#loans-menu").getByRole("link", { name: /Home Loan/ }).click();
    await page.waitForURL(/\/search\?type=home/);
  });
  await t("H06", "Home", "Every footer link", "Each opens the page it names", async () => {
    await page.goto(BASE);
    const links = await page.locator("footer a[href^='/']").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    const bad = [];
    for (const href of links) {
      await page.goto(BASE + href);
      await page.waitForLoadState("load"); await wait(600);
      const p = new URL(page.url()).pathname;
      const want = href.split("?")[0];
      if (p !== want && !(want === "/dashboard" && p === "/login")) bad.push(`${href}→${p}`);
    }
    ok(!bad.length, `Wrong destination: ${bad.join(", ")}`);
    return `${links.length} links checked`;
  });
  await t("H07", "Home", "EMI calculator slider", "Changing the loan amount updates the EMI", async () => {
    await page.goto(BASE); await reveal(page);
    const out = page.locator("#emi [aria-live=polite]").first();
    const before = await out.textContent();
    const slider = page.locator("#emi input[type=range]").first();
    await slider.focus();
    for (let i = 0; i < 10; i++) await slider.press("ArrowRight");
    await wait(300);
    const after = await out.textContent();
    ok(before !== after, `EMI stayed "${before}"`);
  });
  await t("H08", "Home", "FAQ accordion", "Clicking a question expands its answer", async () => {
    await reveal(page); const btn = page.locator("#faq button[aria-expanded]").nth(1);
    await btn.click();
    ok((await btn.getAttribute("aria-expanded")) === "true", "Did not expand");
  });
  await t("H09", "Home", "Callback form submitted empty", "Shows a validation message and sends nothing", async () => {
    const form = page.locator("#contact form");
    await form.getByRole("button", { name: /Call me back/ }).click();
    const msg = await form.locator("#cb-err").textContent();
    ok(/name/i.test(msg), `Message was "${msg}"`);
  });
  await t("H10", "Home", "Unknown URL /this-page-does-not-exist", "Shows a 'page not found' page", async () => {
    await page.goto(BASE + "/this-page-does-not-exist");
    await page.waitForLoadState("load"); await wait(600);
    const notFound = await page.getByText(/page not found|couldn.t find|404/i).count();
    ok(notFound > 0, "Home page is shown instead (no 404 page)");
  });
  await page.context().close();
}

/* Mobile navigation */
{
  const page = await newPage({ width: 375, height: 812 });
  await t("H11", "Home (mobile)", "Mobile menu open → Support", "Menu opens, link navigates, menu closes", async () => {
    await page.goto(BASE);
    await page.getByRole("button", { name: "Open menu" }).click();
    await page.locator("#mobile-menu").getByRole("link", { name: "Support & Help" }).click();
    await page.waitForURL(/\/support/);
    await wait(500); ok(await page.locator("#mobile-menu").isHidden(), "Menu stayed open");
  });
  await page.context().close();
}

/* =========================== SEARCH =========================== */
{
  const page = await newPage();
  await t("S01", "Search", "Pick a loan type", "URL gets type=home and the employment step shows", async () => {
    await page.goto(BASE + "/search");
    await page.getByRole("button", { name: /Home Loan/ }).first().click();
    await page.waitForURL(/type=home/);
    await page.getByRole("heading", { name: /How are you employed/ }).waitFor();
  });
  await t("S02", "Search", "Employment step Continue", "Disabled until an option is picked; then shows details", async () => {
    const cont = page.getByRole("button", { name: /Continue/ });
    ok(await cont.isDisabled(), "Continue was enabled with nothing picked");
    await page.getByRole("radio", { name: /^Salaried/ }).click();
    await cont.click();
    await page.getByRole("heading", { name: /A few details/ }).waitFor();
  });
  await t("S03", "Search", "Submit details empty", "Errors for amount, pincode and income", async () => {
    await page.getByRole("button", { name: /View loan offers/ }).click();
    const errs = await page.locator("[role=alert]").allTextContents();
    ok(errs.length >= 3, `Only ${errs.length} errors: ${errs.join(" | ")}`);
  });
  await t("S04", "Search", "Amount below the minimum (₹1,000 for a home loan)", "Range error for amount", async () => {
    await page.fill("#f-amount", "1000");
    await page.locator("#f-pincode").click();
    const e = await page.locator("#f-amount-help").textContent();
    ok(/between/i.test(e), `Message: "${e}"`);
  });
  await t("S05", "Search", "Invalid pincode 012345", "Pincode error", async () => {
    await page.fill("#f-pincode", "012345");
    await page.locator("#f-income").click();
    const e = await page.locator("#f-pincode-help").textContent();
    ok(/pincode/i.test(e), `Message: "${e}"`);
  });
  await t("S06", "Search", "Valid details", "Opens /offers with all six answers in the URL", async () => {
    await page.fill("#f-amount", "3500000");
    await page.fill("#f-pincode", "400001");
    await page.fill("#f-income", "1800000");
    await page.getByRole("button", { name: /View loan offers/ }).click();
    await page.waitForURL(/\/offers\?/);
    const u = new URL(page.url()).searchParams;
    ok(["type", "emp", "amount", "tenure", "pincode", "income"].every((k) => u.get(k)), `URL: ${page.url()}`);
  });
  await t("S07", "Search", "Browser Back from offers, then Back again, then Forward", "details → employment → details, answers kept", async () => {
    await page.goBack();
    await page.getByRole("heading", { name: /A few details/ }).waitFor();
    ok((await page.inputValue("#f-pincode")) === "400001", "Pincode lost after Back");
    await page.goBack();
    await page.getByRole("heading", { name: /How are you employed/ }).waitFor();
    await page.goForward();
    await page.getByRole("heading", { name: /A few details/ }).waitFor();
  });
  await t("S08", "Search", "Switch loan type chip to Car on the details step", "Stays on details for Car, amount reset, employment kept", async () => {
    await page.getByRole("button", { name: /Car/, pressed: false }).first().click();
    await page.waitForURL(/type=car/);
    const u = new URL(page.url()).searchParams;
    ok(u.get("emp") === "salaried" && !u.get("amount"), `URL: ${page.url()}`);
  });
  await t("S09", "Search", "Stepper 'Loan type' (desktop)", "Returns to the loan-type step", async () => {
    await page.getByRole("button", { name: /Loan type/ }).click();
    await page.getByRole("heading", { name: /What kind of loan/ }).waitFor();
  });
  await page.context().close();
}

/* =========================== OFFERS =========================== */
{
  const page = await newPage();
  await t("O01", "Offers", "Open offers for a ₹35 L home loan", "Matching animation, then a list of offers", async () => {
    // The matching screen now shows only while offers load (P4); hold the local API's reply for 1 s so it is observable.
    await page.route("**/api/offers?**", async (r) => { await wait(1000); await r.continue(); });
    await page.goto(`${BASE}/offers?${OFFERS_Q}`);
    await page.getByText(/Finding the best offers/).waitFor();
    await page.getByRole("heading", { level: 1, name: /Home Loan Offers/ }).waitFor({ timeout: 20000 });
    await page.unroute("**/api/offers?**");
    const n = await offerCards(page).count();
    ok(n > 10, `${n} offers`);
    return `${n} offers listed`;
  });
  // P4 / I7 on their own page, so O02 onwards keep using the same search as before.
  /** Opens offers with the reply held for `hold` ms; returns the matching-screen text, the bar fill at 0.95 s, and how long after the reply the offers appeared. */
  // The old screen waited 2.2 s after the reply; rendering the list takes ~0.25 s in the production build, up to ~1.5 s on the dev server under load.
  const LAG_MS = 2000;
  const timed = async (tenure, hold) => {
    const q = await newPage(); let replied = 0;
    if (hold) await q.route("**/api/offers?**", async (r) => { await wait(hold); await r.continue(); });
    q.on("response", (res) => { if (res.url().includes("/api/offers?")) replied = Date.now(); });
    await q.goto(`${BASE}/offers?${OFFERS_Q.replace("tenure=20", "tenure=" + tenure)}`);
    let text = "", bar = null;
    if (hold) {
      const status = q.getByRole("status").filter({ hasText: /Finding the best offers/ }); await status.waitFor(); text = (await status.textContent()).trim();
      await wait(950); // reply still held: every intro tween must have finished by now
      bar = await q.locator(".match-bar").evaluate((e) => e.getBoundingClientRect().width / e.parentElement.getBoundingClientRect().width).catch(() => null);
    }
    await q.getByRole("heading", { level: 1, name: /Home Loan Offers/ }).waitFor({ timeout: 20000 });
    const lag = replied ? Date.now() - replied : null; await q.context().close();
    return { text, bar, lag };
  };
  await t("O01b", "Offers", "Slow offers reply (held 1.5 s)", "Matching screen without a pincode claim; its bar done by 0.8 s; offers within 2 s of the reply (P4, I7)", async () => {
    const { text, bar, lag } = await timed(25, 1500);
    ok(text && !/pincode/i.test(text) && bar >= 0.99 && lag !== null && lag < LAG_MS, `text "${text}"; bar filled ${bar} at 0.95 s; offers shown ${lag} ms after the reply`);
    return `offers shown ${lag} ms after the reply`;
  });
  // O01c (fast reply) runs against the production build in e2e-forms-search.test.js.
  const rates = async () => (await page.locator("li.offer-card dd.text-brand-700").allTextContents()).map(num);
  await t("O02", "Offers", "Default sort", "Lowest rate first, 'Lowest rate' badge on the first card", async () => {
    const r = await rates();
    ok(r.every((x, i) => i === 0 || r[i - 1] <= x), `Order: ${r.slice(0, 5).join(", ")}`);
  });
  await t("O03", "Offers", "Sort by Lowest EMI", "EMIs ascending", async () => {
    await page.locator("select").first().selectOption("emi");
    await wait(400);
    const emis = (await page.locator("li.offer-card > div:first-child dl > div:nth-child(3) dd").allTextContents()).map(num);
    ok(emis.every((x, i) => i === 0 || emis[i - 1] <= x), `EMIs: ${emis.slice(0, 4).join(", ")}`);
    await page.locator("select").first().selectOption("rate");
  });
  await t("O04", "Offers", "Filter: lender type PSU Bank (sidebar)", "Only PSU Bank offers", async () => {
    await page.locator("aside label", { hasText: "PSU Bank" }).click();
    await wait(300);
    const kinds = await page.locator("li.offer-card p span.rounded-md").first().allTextContents();
    const all = await page.locator("li.offer-card").evaluateAll((els) => els.map((e) => e.textContent.includes("PSU Bank")));
    ok(all.length > 0 && all.every(Boolean), `Non-PSU offers present (${kinds})`);
    return `${all.length} PSU offers`;
  });
  await t("O05", "Offers", "Active-filter chip removal", "Removing the chip restores all offers", async () => {
    await page.getByRole("list", { name: "Active filters" }).getByRole("button").first().click();
    await wait(300);
    ok((await offerCards(page).count()) > 10, "Did not restore");
  });
  await t("O06", "Offers", "Toggle 'Likely eligible'", "No card shows 'EMI above 50% of income'", async () => {
    await page.getByRole("button", { name: /Likely eligible/ }).click();
    await wait(300);
    ok((await page.locator("li.offer-card", { hasText: "EMI above 50%" }).count()) === 0, "Ineligible offers still shown");
    await page.getByRole("button", { name: /Likely eligible/ }).click();
  });
  await t("O07", "Offers", "Filter with no matches (max rate 7%)", "Empty state with a 'Clear filters' button that works", async () => {
    const r = page.locator("aside input[type=range]");
    await r.focus();
    for (let i = 0; i < 12; i++) await r.press("ArrowLeft");
    await page.getByText("No offers match these filters").waitFor();
    await page.getByRole("button", { name: "Clear filters" }).click();
    ok((await offerCards(page).count()) > 10, "Clear filters did not restore");
  });
  await t("O08", "Offers", "Show details", "Expands fees, max amount, features and lender link", async () => {
    const b = page.locator("li.offer-card").first().locator("button[aria-controls]");
    await b.click();
    ok((await b.getAttribute("aria-expanded")) === "true", "Not expanded");
  });
  await t("O09", "Offers", "Compare 3 offers", "Tray shows 'Compare (3)'; 4th checkbox disabled; table lists all 3", async () => {
    const boxes = page.locator("li.offer-card input[type=checkbox]");
    for (let i = 0; i < 3; i++) await boxes.nth(i).check();
    ok(await boxes.nth(3).isDisabled(), "4th compare box still enabled");
    await page.getByRole("button", { name: /Compare \(3\)/ }).click();
    await page.getByRole("heading", { name: "Compare offers" }).waitFor();
    const cols = await page.locator("dialog[open] thead th").count();
    ok(cols === 4, `${cols - 1} lenders in table`);
    await page.getByRole("button", { name: "Close comparison" }).click();
  });
  await t("O10", "Offers", "Save an offer as a guest", "Heart toggles on and a toast confirms", async () => {
    const save = page.locator("li.offer-card").first().getByRole("button", { name: /^Save / });
    await save.click();
    await page.getByText(/saved to your dashboard/).waitFor();
  });
  await t("O11", "Offers", "Apply while logged out", "Redirected to login, with this offers page as `next`", async () => {
    await page.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click();
    await page.waitForURL(/\/login\?next=/);
    ok(decodeURIComponent(page.url()).includes("/offers?type=home"), `URL: ${page.url()}`);
  });
  await t("O12", "Offers", "Invalid / hand-edited offers URL (/offers?type=home)", "Sent back to /search", async () => {
    await page.goto(`${BASE}/offers?type=home`);
    await page.waitForURL(/\/search/);
  });
  await t("O13", "Offers", "'Edit' in the summary bar", "Opens the search details step with answers prefilled", async () => {
    await openOffers(page);
    await page.getByRole("link", { name: /Edit/ }).click();
    await page.getByRole("heading", { name: /A few details/ }).waitFor();
    ok((await page.inputValue("#f-pincode")) === "400001", "Not prefilled");
  });
  await page.context().close();
}
{
  const page = await newPage({ width: 390, height: 844 });
  await t("O14", "Offers (mobile)", "Filter sheet: pick NBFC → Show N offers", "Sheet opens, applies the filter, shows filter count", async () => {
    await openOffers(page);
    await page.getByRole("button", { name: /^Filters/ }).click();
    await page.locator("dialog[open] label", { hasText: "NBFC" }).click();
    await page.locator("dialog[open]").getByRole("button", { name: /^Show \d+ offer/ }).click();
    await wait(400);
    const all = await page.locator("li.offer-card").evaluateAll((els) => els.map((e) => e.textContent.includes("NBFC")));
    ok(all.length && all.every(Boolean), "Filter not applied");
  });
  await page.context().close();
}

/* =========================== LOGIN =========================== */
await ctl("/api/restart");
{
  const page = await newPage();
  await t("L01", "Login", "Send OTP with empty form", "Name error shown, focus on name", async () => {
    await page.goto(BASE + "/login");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    const m = await page.locator("#l-name-msg").textContent();
    ok(/name/i.test(m), `Message: "${m}"`);
  });
  await t("L02", "Login", "Invalid mobile 12345", "Mobile number error", async () => {
    await page.fill("#l-name", "Asha Rao");
    await page.fill("#l-contact", "12345");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    const m = await page.locator("#l-contact-msg").textContent();
    ok(/mobile/i.test(m), `Message: "${m}"`);
  });
  await t("L03", "Login", "Switch to email and enter 'bad@'", "Email error", async () => {
    await page.getByRole("radio", { name: /Email address/ }).click();
    await page.fill("#l-contact", "bad@");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    const m = await page.locator("#l-contact-msg").textContent();
    ok(/email/i.test(m), `Message: "${m}"`);
  });
  await t("L04", "Login", "Valid mobile → Send OTP", "Code step shows; demo code displayed (demo mode)", async () => {
    await page.getByRole("radio", { name: /Mobile number/ }).click();
    await page.fill("#l-contact", "9876500001");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    await page.getByText(/Demo mode — your code is/).waitFor();
  });
  await t("L05", "Login", "Verify with 3 digits", "'Enter all 6 digits' error", async () => {
    await page.locator(".otp-box").first().fill("123");
    await page.getByRole("button", { name: /Verify & continue/ }).click();
    ok(/6 digits/.test(await page.locator("[role=alert]").last().textContent()), "No error");
  });
  await t("L06", "Login", "'Edit details' goes back", "Details step with entered values", async () => {
    await page.getByRole("button", { name: /Edit details/ }).click();
    ok((await page.inputValue("#l-contact")) === "9876500001", "Lost the number");
  });
  await t("L07", "Login", "Full login (demo code)", "Lands on /dashboard, navbar shows Dashboard", async () => {
    await page.getByRole("button", { name: /Send OTP/ }).click();
    await page.getByRole("button", { name: "Fill it" }).click();
    await page.getByRole("button", { name: /Verify & continue/ }).click();
    await page.waitForURL(/\/dashboard/);
    await page.getByRole("heading", { name: /Hi Asha/ }).waitFor();
  });
  await page.context().close();
}
{
  const page = await newPage();
  await t("L08", "Login", "Navbar 'Login' from an offers page", "After login, returns to the same offers page (search kept)", async () => {
    await openOffers(page);
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).click();
    await page.fill("#l-name", "Ravi Iyer");
    await page.fill("#l-contact", "9876500002");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    await page.getByRole("button", { name: "Fill it" }).click();
    await page.getByRole("button", { name: /Verify & continue/ }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    await page.waitForLoadState("load"); await wait(600);
    ok(page.url().includes("/offers?type=home"), `Landed on ${page.url().replace(BASE, "")}`);
  });
  await page.context().close();
}

/* ============ WORKFLOW 1: Home → Search → Offers → Compare → Apply ============ */
await ctl("/api/restart");
let appRef;
{
  const page = await newPage();
  await t("W1", "Workflow", "Home → Search → Offers → Compare → Apply (logged in)", "Application saved in the database; success dialog shows its reference", async () => {
    await login(page, { phone: "9876500003", name: "Neha Gupta" });
    await page.goto(BASE);
    await page.locator("form.hero-search").getByRole("button", { name: /Search Loan/ }).click();
    await page.getByRole("radio", { name: /^Salaried/ }).click();
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.fill("#f-pincode", "560001");
    await page.fill("#f-income", "2400000");
    await page.getByRole("button", { name: /View loan offers/ }).click();
    await page.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
    const boxes = page.locator("li.offer-card input[type=checkbox]");
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    await page.getByRole("button", { name: /Compare \(2\)/ }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "Apply" }).first().click();
    await page.getByRole("heading", { name: "Application started!" }).waitFor();
    appRef = (await page.locator("dialog[open] .tabular-nums").last().textContent()).trim();
    const rows = await sql(`select ref, lender_id, stage from applications where ref = '${appRef}'`);
    ok(rows.length === 1, `No database row for reference ${appRef}`);
    return `Reference ${appRef}, stage ${rows[0].stage}`;
  });
  await t("W1b", "Workflow", "Apply to the same offer again", "Same reference shown; no duplicate row", async () => {
    await page.getByRole("button", { name: "Keep browsing" }).click();
    await page.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click();
    await page.getByRole("heading", { name: "Application started!" }).waitFor();
    const [{ n }] = await sql(`select count(*)::int as n from applications a join users u on u.id = a.user_id where u.phone = '9876500003'`);
    ok(n === 1, `${n} rows in the database`);
  });
  await t("W1c", "Workflow", "'Track it' → Dashboard applications tab", "The application is listed with its reference", async () => {
    await page.getByRole("link", { name: "Track it" }).click();
    await page.getByText(appRef).waitFor();
  });
  await t("D09", "Dashboard", "CRM moves the application to 'sanctioned'", "Tracker shows Sanction done / Disbursal next", async () => {
    await sql(`update applications set stage = 'sanctioned', status = 'approved' where ref = '${appRef}'`);
    await page.reload();
    await page.getByText(appRef).waitFor();
    const current = await page.locator("ol[aria-label='Application progress'] li[aria-current=step]").first().textContent();
    ok(/Disbursal/.test(current), `Current step shown: "${current.trim()}"`);
  });
  await t("D09b", "Dashboard", "Application made on another device", "Listed after login on a new browser", async () => {
    const p2 = await newPage();
    await login(p2, { phone: "9876500003", next: "/dashboard?tab=applications" });
    await p2.waitForLoadState("load"); await wait(1500);
    const found = await p2.getByText(appRef).count();
    await p2.context().close();
    ok(found > 0, "Applications list is empty on the new browser");
  });
  await page.context().close();
}

/* ============ WORKFLOW 2: Home → Login → Dashboard ============ */
await ctl("/api/restart");
{
  const page = await newPage();
  await t("D01", "Dashboard", "Open /dashboard while logged out", "Redirected to /login?next=/dashboard", async () => {
    await page.goto(BASE + "/dashboard");
    await page.waitForURL(/\/login\?next=%2Fdashboard/);
  });
  await t("W2", "Workflow", "Home → Login → Dashboard", "Dashboard greets the user; overview, tabs and quick actions render", async () => {
    await page.goto(BASE);
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).click();
    await page.fill("#l-name", "Kiran Shah");
    await page.fill("#l-contact", "9876500004");
    await page.getByRole("button", { name: /Send OTP/ }).click();
    await page.getByRole("button", { name: "Fill it" }).click();
    await page.getByRole("button", { name: /Verify & continue/ }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    await page.goto(BASE + "/dashboard");
    await page.getByRole("heading", { name: /Hi Kiran/ }).waitFor();
  });
  await t("D02", "Dashboard", "Empty states before any activity", "Applications, Saved and Search history show empty-state messages", async () => {
    for (const [tab, text] of [["applications", "No applications yet"], ["saved", "Nothing saved yet"], ["searches", "No searches yet"]]) {
      await page.goto(`${BASE}/dashboard?tab=${tab}`);
      await page.getByText(text).waitFor();
    }
  });
  await t("D03", "Dashboard", "Search + save, then Saved Offers / Search History tabs", "Both list the item; 'Run again' and delete work", async () => {
    await openOffers(page);
    await page.locator("li.offer-card").first().getByRole("button", { name: /^Save / }).click();
    await page.goto(BASE + "/dashboard?tab=saved");
    await page.getByRole("link", { name: "View offer" }).first().waitFor();
    await page.goto(BASE + "/dashboard?tab=searches");
    await page.getByRole("link", { name: /Run again/ }).first().click();
    await page.waitForURL(/\/offers\?/);
    await page.goto(BASE + "/dashboard?tab=searches");
    await page.getByRole("button", { name: "Delete this search" }).first().click();
    await page.getByText("No searches yet").waitFor();
  });
  await t("D04", "Dashboard", "Tab switching + browser Back", "Back returns to the previous tab", async () => {
    await page.goto(BASE + "/dashboard");
    await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("button", { name: /Saved offers/ }).click();
    await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("button", { name: /Personal details/ }).click();
    await page.goBack();
    await page.waitForURL(/tab=saved/);
  });
  await t("D05", "Dashboard", "Save personal details", "Toast confirms; saved on the server", async () => {
    await page.goto(BASE + "/dashboard?tab=profile");
    await page.fill("input[name=dob]", "1990-05-01");
    await page.fill("input[name=city]", "Mumbai");
    await page.fill("input[name=pan]", "ABCDE1234F");
    await page.getByRole("button", { name: "Save personal details" }).click();
    await page.getByText("Personal details saved").waitFor();
    await wait(800);
    const [row] = await sql(`select profile from users where phone = '9876500004'`);
    ok(row.profile.city === "Mumbai" && row.profile.pan === "ABCDE1234F", `Server profile: ${JSON.stringify(row.profile)}`);
  });
  await t("D06", "Dashboard", "Profile entered elsewhere (other device / CRM), then saved here from a new browser", "Existing details shown and kept", async () => {
    await sql(`update users set profile = profile || '{"address":"12 MG Road","pincode":"400001"}'::jsonb where phone = '9876500004'`);
    const p2 = await newPage();
    await login(p2, { phone: "9876500004", next: "/dashboard?tab=profile" });
    await p2.locator("select[name=gender]").selectOption("Female");
    await p2.getByRole("button", { name: "Save personal details" }).click();
    await p2.getByText("Personal details saved").waitFor();
    await wait(800);
    await p2.context().close();
    const [row] = await sql(`select profile from users where phone = '9876500004'`);
    const lost = ["city", "pan", "dob", "address", "pincode"].filter((k) => !row.profile[k]);
    ok(!lost.length, `Server lost: ${lost.join(", ")}`);
  });
  await t("D07", "Dashboard", "Employment details: salaried, ₹80,000/month", "Borrowing estimate appears; save confirms", async () => {
    await page.goto(BASE + "/dashboard?tab=employment");
    await page.getByRole("radio", { name: /^Salaried/ }).click();
    await page.getByLabel("Net monthly salary (in hand)").fill("80000");
    await page.getByText(/You could borrow up to/).waitFor();
    await page.getByRole("button", { name: "Save employment details" }).click();
    await page.getByText("Employment details saved").waitFor();
  });
  await t("D08", "Dashboard", "Documents: upload PNG, reject .txt, open, delete", "Upload listed 'In review'; .txt refused; opens in a tab; delete removes it", async () => {
    await page.goto(BASE + "/dashboard?tab=documents");
    const png = Buffer.from("89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA6364F8FFBF1E000502027F1A0C2D0000000049454E44AE426082", "hex");
    await page.getByLabel("Upload pan card").setInputFiles({ name: "pan.png", mimeType: "image/png", buffer: png });
    await page.getByText("pan.png").waitFor();
    await page.getByText("In review").first().waitFor();
    await page.getByLabel("Upload aadhaar").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
    await page.getByText(/only PDF, JPG or PNG/).waitFor();
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Open pan.png" }).click()]);
    await popup.waitForURL(/^blob:/, { timeout: 10000 }).catch(() => {});
    ok(popup.url().startsWith("blob:"), `Opened ${popup.url()}`);
    await popup.close();
    await page.getByRole("button", { name: "Delete pan.png" }).click();
    await page.getByText("Document deleted").waitFor();
  });
  await t("D10", "Dashboard", "Log out", "Navbar shows Login; /dashboard redirects; personal data removed from this browser", async () => {
    await page.goto(BASE + "/dashboard?tab=profile");
    await page.getByRole("button", { name: /Log out/ }).first().click();
    await page.goto(BASE + "/dashboard");
    await page.waitForURL(/\/login/);
    const leftovers = await page.evaluate(() => Object.keys(localStorage).filter((k) => /ABCDE1234F/.test(localStorage.getItem(k))));
    ok(!leftovers.length, `PAN still in localStorage key(s): ${leftovers.join(", ")}`);
  });
  await page.context().close();
}

/* =========================== LENDERS / DETAIL =========================== */
{
  const page = await newPage();
  await t("LN01", "Lenders", "Directory + kind filter PSU Bank", "46 lenders; PSU filter shows 10", async () => {
    await page.goto(BASE + "/lenders");
    await page.getByText(/46 lenders/).waitFor();
    await page.getByRole("button", { name: /^PSU Bank/ }).click();
    await page.getByText(/10 lenders/).waitFor();
  });
  await t("LN02", "Lenders", "Search 'hdfc', then 'zzz'", "HDFC Bank shown; then empty-state message", async () => {
    await page.getByRole("button", { name: /^All/ }).click();
    await page.getByLabel("Search lenders").fill("hdfc");
    await page.getByRole("heading", { name: "HDFC Bank" }).waitFor();
    await page.getByLabel("Search lenders").fill("zzz");
    await page.getByText(/No lender matches/).waitFor();
  });
  await t("W5", "Workflow", "Lenders → Lender Details → EMI calculation", "Detail page opens; EMI matches the formula and updates with tenure", async () => {
    await page.getByLabel("Search lenders").fill("");
    await page.getByRole("heading", { name: "State Bank of India" }).click();
    await page.waitForURL(/\/lenders\/sbi/);
    const val = async () => num(await page.locator("#ld-panel p[aria-live=polite]").textContent());
    const a = await val();
    // SBI home 7.5%, default ₹35 L, 20 yrs
    const r = 7.5 / 1200, n = 240, f = Math.pow(1 + r, n), want = Math.round((3500000 * r * f) / (f - 1));
    ok(Math.abs(a - want) <= 1, `EMI ${a}, formula ${want}`);
    await page.locator("#ld-panel").getByRole("radio", { name: "10y" }).click();
    ok((await val()) > a, "EMI did not rise for a shorter tenure");
  });
  await t("LD01", "Lender Details", "Switch product tab to Personal Loan", "Panel shows 10.30% for SBI", async () => {
    await page.getByRole("tab", { name: /Personal Loan/ }).click();
    await page.locator("#ld-panel").getByText("10.30%").first().waitFor();
  });
  await t("LD02", "Lender Details", "Eligibility toggle Self-employed", "Shows ITR requirement", async () => {
    await reveal(page);
    await page.getByRole("radio", { name: "Self-employed" }).click();
    await page.getByText(/ITR filed for the last 2 years/).waitFor();
  });
  await t("LD03", "Lender Details", "Next lender, then browser Back", "Goes to Bank of India, Back returns to SBI", async () => {
    await page.getByRole("link", { name: /Next lender/ }).click();
    await page.waitForURL(/\/lenders\/boi/);
    await page.getByRole("heading", { level: 1, name: "Bank of India" }).waitFor();
    await page.goBack();
    await page.getByRole("heading", { level: 1, name: "State Bank of India" }).waitFor();
  });
  await t("LD04", "Lender Details", "Unknown lender /lenders/nope", "Redirected to /lenders", async () => {
    await page.goto(BASE + "/lenders/nope");
    await page.waitForURL((u) => u.pathname === "/lenders");
  });
  await page.context().close();
}

/* =========================== EMI / CREDIT / SUPPORT =========================== */
await ctl("/api/restart");
{
  const page = await newPage();
  await t("E01", "EMI Calculator", "Default values (₹50 L, 8.5%, 20 yrs)", "EMI ₹43,391 (formula)", async () => {
    await page.goto(BASE + "/emi-calculator");
    const t1 = await page.locator("[aria-live=polite]").first().textContent();
    ok(t1.includes("43,391"), `Shown: ${t1}`);
  });
  await t("E02", "EMI Calculator", "Rate slider to the right", "EMI increases", async () => {
    const before = num(await page.locator("[aria-live=polite]").first().textContent());
    const s = page.locator("input[type=range]").nth(1);
    await s.focus();
    for (let i = 0; i < 20; i++) await s.press("ArrowRight");
    ok(num(await page.locator("[aria-live=polite]").first().textContent()) > before, "Did not increase");
  });
  await t("E03", "EMI Calculator", "Loan-type shortcut link", "Opens the search for that loan", async () => {
    await page.locator("main a[href^='/search?type=']").first().click();
    await page.waitForURL(/\/search\?type=/);
  });

  await t("C01", "Credit Score", "Drag score to 300", "Band label becomes 'Poor'", async () => {
    await page.goto(BASE + "/credit-score");
    const s = page.locator("#score-range");
    await s.waitFor();
    await wait(1200); // hero fade-in: a still-hidden slider cannot take focus
    await s.focus();
    await s.press("Home");
    await page.locator("figcaption", { hasText: "Poor" }).waitFor();
  });
  await t("C02", "Credit Score", "Report form: empty, bad PAN, no consent", "Field errors for each", async () => {
    await page.getByRole("button", { name: /Get my free report/ }).click();
    ok(/name/i.test(await page.locator("#name-e").textContent()), "No name error");
    await page.fill("input[name=name]", "Priya Shah");
    await page.fill("input[name=phone]", "9876500005");
    await page.fill("input[name=pan]", "ABC123");
    await page.getByRole("button", { name: /Get my free report/ }).click();
    ok(/PAN/.test(await page.locator("#pan-e").textContent()), "No PAN error");
    await page.fill("input[name=pan]", "ABCDE1234F");
    await page.getByRole("button", { name: /Get my free report/ }).click();
    ok(/consent/i.test(await page.locator("#consent-e").textContent()), "No consent error");
  });
  await t("W4", "Workflow", "Credit Score → Report request (valid)", "'Request received'; lead saved with source website_credit_report", async () => {
    await page.locator("input[name=consent]").check();
    await page.getByRole("button", { name: /Get my free report/ }).click();
    await page.getByText("Request received").waitFor();
    const rows = await sql(`select kind, source from leads where phone = '9876500005'`);
    ok(rows.length === 1 && rows[0].source === "website_credit_report", JSON.stringify(rows));
  });

  await t("SP01", "Support", "Help search 'documents', then 'qwerty'", "Matching answers, then 'No matching answers'", async () => {
    await page.goto(BASE + "/support");
    await page.fill("#help-search", "documents");
    await page.getByRole("heading", { name: /answers? for/ }).waitFor();
    await page.fill("#help-search", "qwerty");
    await page.getByRole("heading", { name: /No matching answers/ }).waitFor();
  });
  await t("SP02", "Support", "Category 'EMI & repayment'", "Only EMI questions listed", async () => {
    await page.fill("#help-search", "");
    await page.getByRole("button", { name: /EMI & repayment/ }).click();
    await page.getByRole("heading", { name: /^\d answers?/ }).waitFor();
    ok((await page.getByText("How is my EMI calculated?").count()) > 0, "EMI question missing");
  });
  await t("W3", "Workflow", "Support → Callback form (valid)", "'Thanks!' message; lead saved with source website_callback", async () => {
    await reveal(page);
    const form = page.locator("main form").last();
    await form.locator("input[name=name]").fill("Mohan Das");
    await form.locator("input[name=phone]").fill("+91 98765 00006");
    await form.getByRole("button", { name: /Call me back/ }).click();
    await page.getByText(/A loan advisor will call you shortly/).waitFor();
    const rows = await sql(`select source from leads where phone = '9876500006'`);
    ok(rows.length === 1 && rows[0].source === "website_callback", JSON.stringify(rows));
  });
  await t("SP03", "Support", "'Call an advisor' / 'Email us' cards", "Real phone number and email", async () => {
    const tel = await page.locator("a[href^='tel:']").first().getAttribute("href");
    ok(!tel.includes("9999999999"), `Placeholder number ${tel}`);
  });
  await page.context().close();
}

/* =========================== FAILURE BEHAVIOUR =========================== */
await ctl("/api/restart");
{
  const page = await newPage();
  await t("X01", "Support", "API server down → submit callback", "Friendly 'temporarily unavailable' message; button usable again", async () => {
    await page.goto(BASE + "/support");
    await ctl("/api/stop");
    await reveal(page);
    const form = page.locator("main form").last();
    await form.locator("input[name=name]").fill("Mohan Das");
    await form.locator("input[name=phone]").fill("9876500007");
    await form.getByRole("button", { name: /Call me back/ }).click();
    const msg = form.locator("#cb-err");
    await page.waitForFunction(() => document.querySelector("main form:last-of-type #cb-err")?.textContent || document.querySelectorAll("#cb-err")[document.querySelectorAll("#cb-err").length - 1]?.textContent, null, { timeout: 20000 });
    const m = (await page.locator("#cb-err").last().textContent()).trim();
    ok(/temporarily unavailable|try again/i.test(m) && !/\(\d{3}\)/.test(m), `Message: "${m}"`);
    ok(await form.getByRole("button", { name: /Call me back/ }).isEnabled(), "Button stuck disabled");
    return `Message: "${m}"`;
  });
  await t("X02", "Dashboard", "API down → open dashboard documents tab (logged-in session)", "Error message instead of a blank or stuck page", async () => {
    await page.evaluate(() => { localStorage.setItem("avodah.session", JSON.stringify({ id: "9876500008", name: "Offline User", phone: "9876500008" })); localStorage.setItem("avodah.token", "x".repeat(64)); });
    await page.goto(BASE + "/dashboard?tab=documents");
    await page.locator("[role=alert]").first().waitFor({ timeout: 20000 });
    return `Alert: "${(await page.locator("[role=alert]").first().textContent()).trim()}"`;
  });
  await ctl("/api/start");
  await t("X03", "Support", "Database down → submit callback", "Friendly error, no crash; API stays up", async () => {
    await page.evaluate(() => localStorage.clear());
    await page.goto(BASE + "/support");
    await ctl("/db/stop");
    await reveal(page);
    const form = page.locator("main form").last();
    await form.locator("input[name=name]").fill("Mohan Das");
    await form.locator("input[name=phone]").fill("9876500009");
    await form.getByRole("button", { name: /Call me back/ }).click();
    await page.waitForFunction(() => [...document.querySelectorAll("#cb-err")].some((e) => e.textContent), null, { timeout: 25000 });
    const m = (await page.locator("#cb-err").last().textContent()).trim();
    ok(m.length > 0, "No message");
    return `Message: "${m}"`;
  });
  await t("X04", "API", "Health check while the database is down", "/api/health reports failure with HTTP 503", async () => {
    const r = await fetch(API + "/health");
    const body = await r.json();
    ok(r.status === 503, `HTTP ${r.status} ${JSON.stringify(body)}`);
  });
  await ctl("/db/start");
  await t("X05", "Support", "Database back → submit callback again", "Succeeds without restarting the API", async () => {
    await page.goto(BASE + "/support");
    await reveal(page);
    const form = page.locator("main form").last();
    await form.locator("input[name=name]").fill("Mohan Das");
    await form.locator("input[name=phone]").fill("9876500010");
    await form.getByRole("button", { name: /Call me back/ }).click();
    await page.getByText(/A loan advisor will call you shortly/).waitFor({ timeout: 20000 });
  });
  await t("X06", "Offers", "Apply with a saved session but no token", "Treated as logged out (sent to login); no fake reference", async () => {
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem("avodah.session", JSON.stringify({ id: "9876500011", name: "Old Session", phone: "9876500011" })); });
    await openOffers(page);
    await page.locator("li.offer-card").first().getByRole("button", { name: "Apply Now" }).click();
    await page.waitForTimeout(1500);
    const fake = await page.getByRole("heading", { name: "Application started!" }).count();
    ok(!fake, "Showed 'Application started!' although nothing reached the server");
  });
  await page.context().close();
}

/* =========================== LAYOUTS =========================== */
await ctl("/api/restart");
{
  const sizes = [["mobile", 375, 812], ["tablet", 768, 1024], ["desktop", 1440, 900]];
  const pages = [["/", "Home"], ["/search?type=home&emp=salaried", "Search"], [`/offers?${OFFERS_Q}`, "Offers"], ["/dashboard", "Dashboard"], ["/lenders", "Lenders"], ["/lenders/sbi", "Lender Details"], ["/login", "Login"], ["/emi-calculator", "EMI Calculator"], ["/credit-score", "Credit Score"], ["/support", "Support"]];
  const auth = await newPage();
  await login(auth, { phone: "9876500012", name: "Layout Tester" });
  const storage = await auth.context().storageState();
  await auth.context().close();
  for (const [path, name] of pages) {
    const id = `V-${name.replace(/\s/g, "")}`;
    await t(id, name, "Layout at 375 / 768 / 1440 px", "No sideways scrolling; content visible", async () => {
      const problems = [];
      for (const [label, w, h] of sizes) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, storageState: storage });
        const p = await ctx.newPage();
        p.on("pageerror", (e) => pageErrors.push(`${path} @${w} — ${e.message}`));
        await p.goto(BASE + path);
        await p.waitForLoadState("load");
        if (path.startsWith("/offers")) await p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
        await wait(800);
        const over = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (over > 1) problems.push(`${label}: ${over}px wider than screen`);
        await ctx.close();
      }
      ok(!problems.length, problems.join("; "));
    });
  }
}

await t("V-Sticky", "Offers", "Scroll down the offers list (desktop)", "Navbar and summary bar stay pinned at the top", async () => {
  const p = await newPage();
  await openOffers(p);
  for (let i = 0; i < 10; i++) { await p.mouse.wheel(0, 400); await wait(60); }
  await wait(800);
  const tops = await p.evaluate(() => [document.querySelector("header").getBoundingClientRect().top, document.querySelector("main .sticky").getBoundingClientRect().top, window.scrollY]);
  await p.context().close();
  ok(tops[2] > 1000 && Math.abs(tops[0]) < 2 && Math.abs(tops[1] - 72) < 2, `header top ${tops[0]}, summary top ${tops[1]}, scrolled ${tops[2]}`);
});

await t("JS", "All pages", "JavaScript errors during the whole run", "None", async () => {
  ok(!pageErrors.length, `${pageErrors.length}: ${[...new Set(pageErrors)].slice(0, 3).join(" | ")}`);
});

} finally {
  await cleanup();
}
}
