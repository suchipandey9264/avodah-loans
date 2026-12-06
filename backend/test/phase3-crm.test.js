// Phase 3 website ↔ CRM integration — regression tests. Throwaway in-memory PostgreSQL only (harness.js); never Neon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { NEEDS_CRM, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startSite } from "./site.js";

const BACKEND = fileURLToPath(new URL("..", import.meta.url));

/** Runs the seed script against `url` with exactly this env (never backend/.env); resolves { code, out }. */
const runSeed = (url) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["src/scripts/seed.js"], { cwd: BACKEND, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL: url, PG_POOL_MAX: "1" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("exit", (code) => resolve({ code, out }));
});

if (NEEDS_CRM) test("Phase 3 CRM integration tests", { skip: NEEDS_CRM }, () => {});
else {
  const stack = await startStack();
  const get = (path) => fetch(stack.apiUrl + path).then(async (r) => ({ status: r.status, json: await r.json() }));
  const lender = async (id) => (await stack.sql(`select name, lowest_rate, active, products from lenders where id = '${id}'`))[0];
  try {
    await test("D1: re-running the seed adds missing lenders and never overwrites lenders edited in the CRM", async () => {
      const total = (await stack.sql("select count(*)::int as n from lenders"))[0].n;
      const products = JSON.stringify([{ type: "home", rate: 6.95, maxAmount: 50000000, maxTenure: 30 }]);
      // CRM staff edit lenders (throwaway database): rename + reprice SBI, deactivate Bank of India, remove HDFC.
      await stack.sql(`update lenders set name = 'SBI (CRM edit)', lowest_rate = 6.95, products = '${products}' where id = 'sbi'`);
      await stack.sql("update lenders set active = false where id = 'boi'");
      const hdfc = await lender("hdfc");
      await stack.sql("delete from lenders where id = 'hdfc'");

      const run = await runSeed(stack.DATABASE_URL);
      assert.equal(run.code, 0, run.out);
      assert.match(run.out, new RegExp(`Lenders: 1 added, ${total - 1} already present`));

      const sbi = await lender("sbi");
      assert.deepEqual([sbi.name, sbi.lowest_rate, sbi.products], ["SBI (CRM edit)", 6.95, JSON.parse(products)], "the CRM's edit was overwritten");
      assert.equal((await lender("boi")).active, false, "a lender deactivated in the CRM was switched back on");
      assert.deepEqual(await lender("hdfc"), hdfc, "the missing lender was not added back from the catalogue");

      const again = await runSeed(stack.DATABASE_URL);
      assert.equal(again.code, 0, again.out);
      assert.match(again.out, new RegExp(`Lenders: 0 added, ${total} already present`));
      assert.equal((await stack.sql("select count(*)::int as n from lenders"))[0].n, total);
    });

    /* ---------- 3.3: contact details from CRM Settings → Website (I4) ---------- */
    const NONE = { phone: null, email: null, city: null, supportHours: null };
    const setWebsite = (value) => stack.sql(`insert into app_settings (key, value) values ('website', '${JSON.stringify(value)}') on conflict (key) do update set value = excluded.value`);

    await test("I4: with nothing set in the CRM, /api/site-settings returns no values (the site keeps its own)", async () => {
      const r = await get("/site-settings");
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, NONE);
    });
    await test("I4: only phone, email, city and support hours are returned — never the general settings or other keys", async () => {
      await stack.sql(`insert into app_settings (key, value) values ('general', '{"notificationEmail":"ops-secret@example.com","leadAssignment":"auto"}') on conflict (key) do update set value = excluded.value`);
      await setWebsite({ phone: " +91 22 4000-1234 ", email: "help@example.com", city: "Pune, Maharashtra", supportHours: "Mon–Fri, 10am–6pm", internalNote: "do not show" });
      const r = await get("/site-settings");
      assert.deepEqual(r.json, { phone: "+91 22 4000-1234", email: "help@example.com", city: "Pune, Maharashtra", supportHours: "Mon–Fri, 10am–6pm" });
      assert.doesNotMatch(JSON.stringify(r.json), /ops-secret|leadAssignment|do not show/);
    });
    await test("I4: values that don't look like a phone, email or short text are dropped (the site keeps its own for them)", async () => {
      await setWebsite({ phone: "javascript:alert(1)", email: "not-an-email", city: "x".repeat(101), supportHours: 42 });
      assert.deepEqual((await get("/site-settings")).json, NONE);
    });
    await test("I4: a database without the CRM's settings table still answers (built-in values)", async () => {
      const db = await PGlite.create();
      const port = 20000 + Math.floor(Math.random() * 20000);
      const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
      await server.start();
      const child = spawn(process.execPath, ["src/server.js"], { cwd: BACKEND, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: String(port + 1), NODE_ENV: "development", DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`, PG_POOL_MAX: "1" } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      try {
        for (let i = 0; i < 100 && !/AvodahLoans API on/.test(out); i++) await wait(100);
        const r = await fetch(`http://127.0.0.1:${port + 1}/api/site-settings`);
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), NONE);
      } finally {
        child.kill();
        await within(server.stop());
        await within(db.close());
      }
    });

    if (NEEDS_BROWSER) {
      await test("Phase 3.3 browser checks", { skip: NEEDS_BROWSER }, () => {});
    } else {
      const site = await startSite(stack.apiPort);
      const browser = await launchBrowser();
      try {
        await test("I4: the footer and Support page show the CRM's contact details, and the built-in ones when none are set", async () => {
          const p = await (await browser.newContext()).newPage();
          await setWebsite({ phone: "+91 22 4000 1234", email: "help@example.com", city: "Pune, Maharashtra", supportHours: "Mon–Fri, 10am–6pm" });
          await p.goto(site.url + "/support");
          await p.locator("footer").getByText("help@example.com").waitFor();
          // The Support page renders after the footer and picks up the settings a moment later: wait for its own link.
          await p.locator("main a[href='tel:+912240001234']").first().waitFor({ timeout: 10000 }).catch(() => {});
          assert.equal(await p.locator("main a[href^='tel:']").first().getAttribute("href"), "tel:+912240001234");
          assert.match(await p.locator("footer").textContent(), /\+91 22 4000 1234.*help@example\.com.*Pune, Maharashtra/s);
          await p.getByText("Mon–Fri, 10am–6pm").first().waitFor({ timeout: 10000 }).catch(() => {});
          assert.ok(await p.getByText("Mon–Fri, 10am–6pm").count(), "support hours not shown");
          await stack.sql("delete from app_settings where key = 'website'");
          await p.reload(); await p.locator("footer").getByText("info@compareprojects.in").waitFor();
          assert.equal(await p.locator("main a[href^='tel:']").first().getAttribute("href"), "tel:+919999999999");
          assert.ok(await p.getByText("Mon–Sat, 9am–7pm").count());
          await p.context().close();
        });

        /* ---------- 3.1: lenders and offers from the CRM-managed lenders table (I1, FSA-16) ---------- */
        const HOME = "/offers?type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000";
        const newPage = async () => {
          const p = await (await browser.newContext()).newPage();
          p.errors = [];
          p.on("pageerror", (e) => p.errors.push(e.message));
          return p;
        };
        const offersReady = (p) => p.getByRole("heading", { level: 1, name: /Offers/ }).waitFor({ timeout: 20000 });
        const addLender = (id, name, logo) => stack.sql(`insert into lenders (id, name, full_name, logo, kind, tier, sort_order, products, fee, about, lowest_rate)
          values ('${id}', '${name}', '${name} Ltd.', ${logo === null ? "null" : `'${logo}'`}, 'PVT Bank', 3, 900, '[{"type":"home","rate":8.1,"maxAmount":20000000,"maxTenure":30}]', null, null, 8.1)`);

        await test("I1: a rate changed in the CRM shows on the Offers, Lenders and lender pages", async () => {
          await stack.sql(`update lenders set name = 'State Bank of India', active = true, lowest_rate = 6.85,
            products = '[{"type":"home","rate":6.85,"maxAmount":50000000,"maxTenure":30,"features":["Door step service"]}]' where id = 'sbi'`);
          const p = await newPage();
          await p.goto(site.url + HOME); await offersReady(p);
          assert.match(await p.locator("li.offer-card", { has: p.locator("a[href='/lenders/sbi']") }).first().textContent(), /6\.85%/);
          await p.goto(site.url + "/lenders"); await p.locator("li.lender-tile").first().waitFor();
          assert.match(await p.locator("li.lender-tile", { has: p.locator("a[href='/lenders/sbi']") }).textContent(), /6\.85%/);
          await p.goto(site.url + "/lenders/sbi");
          assert.match(await p.locator("#ld-panel").textContent(), /6\.85%/);
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("I1: a lender deactivated in the CRM disappears from the list, the offers and the filter, and its page redirects", async () => {
          await stack.sql("update lenders set active = false where id = 'boi'");
          const p = await newPage();
          await p.goto(site.url + "/lenders"); await p.locator("li.lender-tile").first().waitFor();
          assert.equal(await p.locator("a[href='/lenders/boi']").count(), 0, "listed on the Lenders page");
          await p.goto(site.url + HOME); await offersReady(p);
          assert.equal(await p.locator("li.offer-card a[href='/lenders/boi']").count(), 0, "offered");
          const filterNames = await p.locator("aside label span.font-semibold").allTextContents();
          assert.ok(filterNames.length && !filterNames.includes("Bank of India"), "in the lender filter"); // exact name: "State Bank of India" etc. stay
          await p.goto(site.url + "/lenders/boi"); await p.waitForURL((u) => u.pathname === "/lenders");
          await p.context().close();
        });

        await test("I1: logos — none or an invalid value shows initials; a catalogue name, a site path and an https link show the image", async () => {
          await addLender("nologo", "Nologo Finance", null);
          await addLender("badlogo", "Badlogo Capital", "javascript:alert(1)");
          await addLender("pathlogo", "Pathlogo Bank", "/bank-logos/sbi.png");
          await addLender("httpslogo", "Httpslogo Bank", "https://logos.example/h.png");
          const p = await newPage();
          await p.route("https://logos.example/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA6364F8FFBF1E000502027F1A0C2D0000000049454E44AE426082", "hex") }));
          await p.goto(site.url + "/lenders"); await p.locator("li.lender-tile").first().waitFor();
          const tile = (id) => p.locator("li.lender-tile", { has: p.locator(`a[href='/lenders/${id}']`) });
          assert.equal(await tile("nologo").locator("img").count(), 0);
          assert.match(await tile("nologo").textContent(), /^NF/);
          assert.equal(await tile("badlogo").locator("img").count(), 0, "an invalid logo value was used as an image");
          assert.equal(await tile("pathlogo").locator("img").getAttribute("src"), "/bank-logos/sbi.png");
          assert.equal(await tile("httpslogo").locator("img").getAttribute("src"), "https://logos.example/h.png");
          assert.equal(await tile("hdfc").locator("img").getAttribute("src"), "/bank-logos/hdfs.png");
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("I1: if the lender list can't load, the Lenders page shows an error and Try again recovers", async () => {
          const p = await newPage();
          await p.route("**/api/lenders", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Something went wrong"}' }));
          await p.goto(site.url + "/lenders");
          await p.getByRole("alert").filter({ hasText: "We couldn’t load the lenders" }).waitFor();
          await p.unroute("**/api/lenders");
          await p.getByRole("button", { name: "Try again" }).click();
          await p.locator("li.lender-tile").first().waitFor();
          assert.equal(await p.getByRole("alert").count(), 0);
          await p.context().close();
        });

        await test("I1: if offers can't load, the page shows an error, no search is recorded, and Try again recovers", async () => {
          const p = await newPage();
          const searches = () => p.evaluate(() => JSON.parse(localStorage.getItem("avodah.activity.guest") ?? "{}").searches ?? []);
          await p.route("**/api/offers?*", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Something went wrong"}' }));
          await p.goto(site.url + HOME);
          await p.getByRole("alert").filter({ hasText: "We couldn’t load offers right now" }).waitFor();
          assert.equal((await searches()).length, 0, "a failed search was recorded on the dashboard");
          await p.unroute("**/api/offers?*");
          await p.getByRole("button", { name: "Try again" }).click(); await offersReady(p);
          assert.ok(await p.locator("li.offer-card").count());
          await p.waitForFunction(() => (JSON.parse(localStorage.getItem("avodah.activity.guest") ?? "{}").searches ?? []).length === 1, null, { timeout: 5000 });
          await p.context().close();
        });

        await test("I1: a search no lender offers shows the empty state", async () => {
          const car = (await stack.sql(`select id from lenders where active and products @> '[{"type":"car"}]'`)).map((r) => `'${r.id}'`);
          await stack.sql(`update lenders set active = false where id in (${car.join(",")})`);
          try {
            const p = await newPage();
            await p.goto(site.url + "/offers?type=car&emp=salaried&amount=800000&tenure=5&pincode=400001&income=1800000"); await offersReady(p);
            await p.getByText("No lender offers a car loan for these details").waitFor();
            assert.equal(await p.locator("li.offer-card").count(), 0);
            await p.context().close();
          } finally {
            await stack.sql(`update lenders set active = true where id in (${car.join(",")})`);
          }
        });

        await test("I1: a saved salary bank that isn't in the CRM lender list stays selected and is kept after saving", async () => {
          const p = await newPage();
          await p.goto(`${site.url}/login?next=${encodeURIComponent("/dashboard")}`);
          await p.fill("#l-name", "Bank Keeper"); await p.fill("#l-contact", "9300000101");
          await p.getByRole("button", { name: /Send OTP/ }).click(); await p.getByRole("button", { name: "Fill it" }).click();
          await p.getByRole("button", { name: /Verify & continue/ }).click(); await p.waitForURL((u) => !u.pathname.startsWith("/login"));
          await stack.sql(`update users set profile = '{"emp":"salaried","employment":{"company":"Infosys","salaryBank":"Old Co-operative Bank","updatedAt":1}}' where phone = '9300000101'`);
          await p.goto(site.url + "/dashboard?tab=employment");
          await p.getByLabel("Designation").waitFor();
          await p.waitForLoadState("networkidle"); // the lender list has loaded into the dropdown
          assert.equal(await p.getByLabel("Salary account bank").inputValue(), "Old Co-operative Bank");
          await p.getByLabel("Designation").fill("Analyst");
          await p.getByRole("button", { name: "Save employment details" }).click(); await p.getByText("Employment details saved").waitFor();
          const [{ e }] = await stack.sql("select profile->'employment' as e from users where phone = '9300000101'");
          assert.deepEqual([e.salaryBank, e.designation, e.company], ["Old Co-operative Bank", "Analyst", "Infosys"]);
          await p.context().close();
        });
      } finally {
        await within(browser.close());
        await within(site.close());
      }
    }
  } finally {
    await stack.stop();
    setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
  }
}
