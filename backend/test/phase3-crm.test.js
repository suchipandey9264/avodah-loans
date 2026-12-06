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
