// Phase 3 website ↔ CRM integration — regression tests. Throwaway in-memory PostgreSQL only (harness.js); never Neon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { CAPTCHA, NEEDS_CRM, startStack, wait, within } from "./harness.js";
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

    /* ---------- 3.2: account activity on the server (I2) — API ---------- */
    const call = (method, path, body, token) =>
      fetch(stack.apiUrl + path, { method, headers: { ...(body && { "Content-Type": "application/json" }), ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    const tokenFor = async (phone) => (await call("POST", "/auth/verify", { phone, otp: "000000", name: "Activity Test" })).json.token;
    const activity = async (token) => (await call("GET", "/me/activity", null, token)).json;
    const search = (q, extra = {}) => ({ query: `?q=${q}`, type: "home", income: 1800000, pincode: "400001", ...extra });

    await test("I2: re-running a search or re-saving an offer keeps one entry; lists keep the newest 30 searches / 20 comparisons", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000201");
      for (let i = 0; i < 33; i++) await call("POST", "/me/activity/searches", search(i % 31), t);
      for (let i = 0; i < 22; i++) await call("POST", "/me/activity/compares", { names: [`L${i}`, "M"], type: "home" }, t);
      const first = await call("POST", "/me/activity/saved", { key: "home:sbi", name: "SBI" }, t);
      assert.equal(first.status, 201);
      assert.equal(typeof first.json.ts, "number"); // the item, as before…
      assert.equal(first.json.list.length, 1); // …plus the updated list
      await call("POST", "/me/activity/saved", { key: "home:sbi", name: "SBI" }, t);
      const a = await activity(t);
      assert.equal(a.searches.length, 30);
      assert.equal(new Set(a.searches.map((x) => x.query)).size, 30, "duplicate searches");
      assert.equal(a.searches[0].query, "?q=1", "the newest search is first");
      assert.equal(a.compares.length, 20);
      assert.equal(a.saved.length, 1);
    });

    await test("I2: merging the same browser activity twice (a lost answer, retried) adds nothing the second time", async () => {
      const t = await tokenFor("9300000202");
      const ts = Date.now();
      const guest = { searches: [search("g1", { ts }), search("g2", { ts: ts - 1 })], saved: [{ key: "home:hdfc", name: "HDFC", ts }], compares: [{ names: ["A", "B"], type: "home", ts }], callbacks: [{ name: "Guest", ts }] };
      const once = await call("POST", "/me/activity/merge", guest, t);
      const twice = await call("POST", "/me/activity/merge", guest, t);
      assert.equal(once.status, 200);
      assert.deepEqual(twice.json, once.json);
      assert.deepEqual([once.json.searches.length, once.json.saved.length, once.json.compares.length, once.json.callbacks.length], [2, 1, 1, 1]);
    });

    await test("I2: a customer can't read, remove from, clear or merge into another customer's activity", async () => {
      const a = await tokenFor("9300000203");
      const b = await tokenFor("9300000204");
      await call("POST", "/me/activity/saved", { key: "home:sbi", name: "SBI" }, a);
      await call("POST", "/me/activity/searches", search("a"), a);
      assert.equal((await activity(b)).saved.length, 0, "B sees A's saved offers");
      await call("DELETE", "/me/activity/saved?key=home%3Asbi", null, b);
      await call("DELETE", "/me/activity", null, b);
      await call("POST", "/me/activity/merge", { saved: [{ key: "home:axis", name: "Axis", ts: Date.now() }] }, b);
      const mine = await activity(a);
      assert.deepEqual([mine.saved.map((x) => x.key), mine.searches.length], [["home:sbi"], 1]);
      assert.equal((await call("GET", "/me/activity", null, "not-a-token")).status, 401);
    });

    await test("I2: Clear activity empties only the five activity lists — applications, profile and leads stay", async () => {
      const t = await tokenFor("9300000205");
      await call("POST", "/me/activity/searches", search("c"), t);
      await call("POST", "/me/activity/saved", { key: "home:sbi", name: "SBI" }, t);
      await call("POST", "/me/activity/compares", { names: ["A", "B"], type: "home" }, t);
      await call("PATCH", "/me/profile", { city: "Pune" }, t);
      assert.equal((await call("POST", "/applications", { id: "hdfc", type: "home", loanAmount: 3500000, tenureMonths: 240, emp: "salaried", pincode: "400001" }, t)).status, 201);
      assert.equal((await call("POST", "/leads/callback", { captchaToken: CAPTCHA, name: "Clear Test", phone: "9300000205" }, t)).status, 201);
      const cleared = await call("DELETE", "/me/activity", null, t);
      assert.equal(cleared.status, 200);
      const a = await activity(t);
      for (const k of ["searches", "saved", "compares", "credit", "callbacks"]) assert.deepEqual(a[k], [], k);
      assert.equal(a.applications.length, 1, "application removed");
      assert.equal(a.profile.city, "Pune", "profile changed");
      const [{ n }] = await stack.sql("select count(*)::int as n from leads where phone = '9300000205'");
      assert.equal(n, 1, "lead removed");
    });

    // Requests sent at the same moment, 20 times each. (The throwaway database runs one statement at a time, so these
    // catch read-then-write races in the application code; true parallel transactions rely on PostgreSQL's row locks.)
    await test("I2 concurrency: merge + add at the same moment keeps both", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000210");
      for (let i = 0; i < 20; i++) {
        await call("DELETE", "/me/activity", null, t);
        await Promise.all([call("POST", "/me/activity/merge", { searches: [search(`g${i}`, { ts: Date.now() })] }, t), call("POST", "/me/activity/searches", search(`s${i}`), t)]);
        const q = (await activity(t)).searches.map((x) => x.query);
        assert.ok(q.includes(`?q=g${i}`) && q.includes(`?q=s${i}`) && q.length === 2, `run ${i}: ${q}`);
      }
    });
    await test("I2 concurrency: merge + delete at the same moment — the deleted item goes, everything else stays", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000211");
      for (let i = 0; i < 20; i++) {
        await call("DELETE", "/me/activity", null, t);
        await call("POST", "/me/activity/saved", { key: "home:x", name: "X" }, t);
        await call("POST", "/me/activity/saved", { key: "home:y", name: "Y" }, t);
        await Promise.all([call("POST", "/me/activity/merge", { saved: [{ key: "home:z", name: "Z", ts: Date.now() }] }, t), call("DELETE", "/me/activity/saved?key=home%3Ax", null, t)]);
        const keys = (await activity(t)).saved.map((x) => x.key).sort();
        assert.deepEqual(keys, ["home:y", "home:z"], `run ${i}`);
      }
    });
    await test("I2 concurrency: clear + add at the same moment — never a mix of old and new", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000212");
      for (let i = 0; i < 20; i++) {
        await call("POST", "/me/activity/searches", search(`old${i}a`), t);
        await call("POST", "/me/activity/searches", search(`old${i}b`), t);
        await Promise.all([call("DELETE", "/me/activity", null, t), call("POST", "/me/activity/searches", search(`new${i}`), t)]);
        const q = (await activity(t)).searches.map((x) => x.query);
        assert.ok(q.length === 0 || (q.length === 1 && q[0] === `?q=new${i}`), `run ${i}: ${q}`);
      }
    });
    await test("I2 concurrency: two devices adding at the same moment both keep their item", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000213");
      for (let i = 0; i < 20; i++) {
        await call("DELETE", "/me/activity", null, t);
        await Promise.all([call("POST", "/me/activity/saved", { key: `home:a${i}`, name: "A" }, t), call("POST", "/me/activity/saved", { key: `home:b${i}`, name: "B" }, t)]);
        assert.deepEqual((await activity(t)).saved.map((x) => x.key).sort(), [`home:a${i}`, `home:b${i}`], `run ${i}`);
      }
    });

    /* ---------- 3.4: one open lead per phone number (I5) ---------- */
    const DUP = "We already have an open request associated with this number. Please wait for our team to follow up. There's no need to submit another request.";
    const DUP_CREDIT = `${DUP} You can discuss your credit-report request with the advisor handling your existing enquiry.`;
    const callback = (phone, extra = {}, token) => call("POST", "/leads/callback", { captchaToken: CAPTCHA, name: "Lead Person", phone, ...extra }, token);
    const credit = (phone) => call("POST", "/leads/credit-report", { captchaToken: CAPTCHA, name: "Lead Person", phone, pan: "ABCDE1234F", consent: true });
    const leadCount = async (phone) => (await stack.sql(`select count(*)::int as n from leads where phone = '${phone}'`))[0].n;

    await test("I5: a second request from a number with an open lead is refused (409) with the friendly message", async () => {
      await stack.restartApi(); // fresh hourly lead limits
      assert.equal((await callback("9300000401")).status, 201);
      const again = await callback("9300000401");
      assert.equal(again.status, 409);
      assert.equal(again.json.error, DUP);
      assert.equal(await leadCount("9300000401"), 1);
      assert.equal((await callback("9300000402")).status, 201, "a different number was refused");
    });
    await test("I5: the refusal reveals nothing about the existing lead", async () => {
      await stack.restartApi();
      assert.equal((await callback("9300000403", { name: "Secret Person", message: "private note" })).status, 201);
      const [{ ref }] = await stack.sql("select ref from leads where phone = '9300000403'");
      const r = await callback("9300000403", { name: "Someone Else" });
      assert.equal(r.status, 409);
      assert.deepEqual(Object.keys(r.json), ["error"], "extra fields in the answer");
      assert.doesNotMatch(JSON.stringify(r.json), new RegExp(`Secret|private|${ref}|callback|"new"`, "i"));
    });
    await test("I5: converted, lost and deleted leads don't block a new enquiry", async () => {
      await stack.restartApi();
      const p = "9300000404";
      const close = (set) => stack.sql(`update leads set ${set} where phone = '${p}' and deleted_at is null and status in ('new','contacted','interested','docs_pending','qualified')`);
      assert.equal((await callback(p)).status, 201);
      await close("status = 'converted'");
      assert.equal((await callback(p)).status, 201, "blocked by a converted lead");
      await close("status = 'lost'");
      assert.equal((await callback(p)).status, 201, "blocked by a lost lead");
      await close("deleted_at = now()");
      assert.equal((await callback(p)).status, 201, "blocked by a deleted lead");
      assert.equal((await callback(p)).status, 409, "the new open lead should block the next one");
    });
    await test("I5: one open lead per number across both forms (callback ↔ credit report)", async () => {
      await stack.restartApi();
      assert.equal((await callback("9300000405")).status, 201);
      const c = await credit("9300000405");
      assert.deepEqual([c.status, c.json.error], [409, DUP_CREDIT]);
      assert.equal((await credit("9300000406")).status, 201);
      const b = await callback("9300000406");
      assert.deepEqual([b.status, b.json.error], [409, DUP]);
      assert.deepEqual([await leadCount("9300000405"), await leadCount("9300000406")], [1, 1]);
    });
    await test("I5 concurrency: two identical requests at the same moment create exactly one lead (10 runs)", async () => {
      for (let i = 0; i < 10; i++) {
        await stack.restartApi(); // fresh hourly lead limits
        const phone = `93000005${String(i).padStart(2, "0")}`;
        const statuses = (await Promise.all([callback(phone), callback(phone)])).map((r) => r.status).sort();
        assert.deepEqual(statuses, [201, 409], `run ${i}`);
        assert.equal(await leadCount(phone), 1, `run ${i}`);
      }
    });
    await test("I5: a refused duplicate from a logged-in customer adds nothing to their dashboard", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000407");
      assert.equal((await callback("9300000407", {}, t)).status, 201);
      assert.equal((await callback("9300000407", {}, t)).status, 409);
      assert.equal((await activity(t)).callbacks.length, 1);
    });
    await test("I5: refusals count toward the hourly limit (5 requests, then 429)", async () => {
      await stack.restartApi();
      assert.equal((await callback("9300000408")).status, 201);
      for (let i = 0; i < 4; i++) assert.equal((await callback("9300000408")).status, 409);
      assert.equal((await callback("9300000409")).status, 429);
    });

    /* ---------- 4.6: request status on the dashboard (F10) — API ---------- */
    const userIdOf = async (phone) => (await stack.sql(`select id from users where phone = '${phone}'`))[0].id;
    /** Inserts a lead straight into the throwaway database (the CRM's columns included), as CRM staff or the forms would leave it. */
    const lit = (v) => (v instanceof Date ? `'${v.toISOString()}'` : typeof v === "object" ? `'${JSON.stringify(v)}'::jsonb` : `'${String(v).replace(/'/g, "''")}'`);
    const addLead = (cols) => {
      const c = { kind: "callback", phone: "9300000799", details: {}, ...cols };
      return stack.sql(`insert into leads (${Object.keys(c).join(", ")}) values (${Object.values(c).map(lit).join(", ")})`);
    };

    await test("F10: the dashboard lists only the customer's own website requests — newest first, CRM status, no private fields", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000701"), other = await tokenFor("9300000702");
      const uid = await userIdOf("9300000701"), theirUid = await userIdOf("9300000702");
      assert.equal((await call("POST", "/leads/callback", { captchaToken: CAPTCHA, name: "Own Callback", phone: "9300000701" }, t)).status, 201); // linked by the form
      await addLead({ kind: "credit-report", name: "Own Credit", phone: "9300000701", user_id: uid, status: "contacted", details: { pan: "ABCDE1234F", consent: true }, created_at: new Date(Date.now() + 60e3) });
      await addLead({ kind: "crm", name: "Staff Lead", phone: "9300000701", user_id: uid, status: "qualified" }); // added in the CRM: not shown
      await addLead({ name: "Deleted Lead", phone: "9300000701", user_id: uid, deleted_at: new Date() }); // deleted in the CRM: not shown
      await addLead({ name: "Guest Lead", phone: "9300000701" }); // a guest request on the same number: never matched by phone
      await addLead({ name: "Their Lead", phone: "9300000702", user_id: theirUid, status: "lost" });
      const mine = (await activity(t)).requests;
      assert.deepEqual(mine.map((r) => [r.kind, r.name, r.status]), [["credit-report", "Own Credit", "contacted"], ["callback", "Own Callback", "new"]]);
      for (const r of mine) assert.deepEqual(Object.keys(r).sort(), ["kind", "name", "ref", "status", "ts"]);
      assert.ok(mine.every((r) => /^L-\d+$/.test(r.ref) && Number.isFinite(r.ts)), JSON.stringify(mine));
      assert.doesNotMatch(JSON.stringify(mine), /9300000701|ABCDE1234F|pan|consent|owner|lost_reason/);
      assert.deepEqual((await activity(other)).requests.map((r) => [r.name, r.status]), [["Their Lead", "lost"]]);
    });

    await test("F10: at most the newest 50 requests are returned", async () => {
      const t = await tokenFor("9300000703"); const uid = await userIdOf("9300000703");
      await stack.sql(`insert into leads (kind, name, phone, user_id, created_at) select 'callback', 'Bulk ' || i, '9300000703', '${uid}', now() - (i || ' minutes')::interval from generate_series(1, 55) i`);
      const list = (await activity(t)).requests;
      assert.equal(list.length, 50);
      assert.deepEqual([list[0].name, list[49].name], ["Bulk 1", "Bulk 50"]);
    });

    await test("F10: Clear activity keeps the customer's requests and their status", async () => {
      const t = await tokenFor("9300000701");
      assert.equal((await call("DELETE", "/me/activity", null, t)).status, 200);
      const a = await activity(t);
      assert.deepEqual(a.callbacks, []); // the activity copy is cleared as before
      assert.deepEqual(a.requests.map((r) => [r.name, r.status]), [["Own Credit", "contacted"], ["Own Callback", "new"]]);
    });

    /* ---------- 3.5: customer sessions — 7 days idle, 30 days max, log out of all devices (SEC-04) ---------- */
    const DAY = 864e5;
    const hashOf = (t) => createHash("sha256").update(t).digest("hex");
    const sess = async (t) => (await stack.sql(`select extract(epoch from expires_at) * 1000 as e, extract(epoch from created_at) * 1000 as c from sessions where token_hash = '${hashOf(t)}'`))[0];
    const setSess = (t, set) => stack.sql(`update sessions set ${set} where token_hash = '${hashOf(t)}'`);
    const me = async (t) => (await call("GET", "/auth/me", null, t)).status;
    const near = (a, b, ms = 60e3) => Math.abs(Number(a) - Number(b)) < ms;

    await test("SEC-04: a new session lasts 7 days without use; once expired the API answers 401", async () => {
      await stack.restartApi(); // fresh per-IP login limits
      const t = await tokenFor("9300000601");
      const s = await sess(t);
      assert.ok(near(s.e - s.c, 7 * DAY), `expiry ${(s.e - s.c) / DAY} days after login`);
      await setSess(t, "expires_at = now() - interval '1 second'");
      assert.equal(await me(t), 401);
    });
    await test("SEC-04: use renews the expiry to 7 days ahead, but never beyond 30 days from login", async () => {
      const t = await tokenFor("9300000602");
      await setSess(t, "expires_at = now() + interval '1 day'");
      assert.equal(await me(t), 200);
      let s = await sess(t);
      assert.ok(near(s.e, Date.now() + 7 * DAY), "not renewed to 7 days ahead");
      await setSess(t, "created_at = now() - interval '29 days 21 hours', expires_at = now() + interval '1 hour'"); // 3 hours left of the 30 days
      assert.equal(await me(t), 200);
      s = await sess(t);
      assert.ok(near(s.e, Number(s.c) + 30 * DAY), `renewed past 30 days from login: ${(s.e - s.c) / DAY} days`);
    });
    await test("SEC-04: a session older than 30 days is refused even with a future expiry", async () => {
      const t = await tokenFor("9300000603");
      await setSess(t, "created_at = now() - interval '31 days', expires_at = now() + interval '5 days'");
      assert.equal(await me(t), 401);
    });
    await test("SEC-04: renewal writes at most once an hour", async () => {
      const t = await tokenFor("9300000604");
      const before = await sess(t);
      for (let i = 0; i < 3; i++) assert.equal(await me(t), 200);
      assert.equal(Number((await sess(t)).e), Number(before.e), "the expiry was rewritten within the hour");
      await setSess(t, "expires_at = now() + interval '7 days' - interval '2 hours'");
      assert.equal(await me(t), 200);
      assert.ok(near((await sess(t)).e, Date.now() + 7 * DAY), "not renewed after more than an hour");
    });
    await test("SEC-04 transition: a session from before the policy (30-day expiry) moves to the 7-day rule on first use, within 30 days of login", async () => {
      await stack.restartApi();
      const t = await tokenFor("9300000605");
      await setSess(t, "created_at = now() - interval '2 days', expires_at = created_at + interval '30 days'");
      assert.equal(await me(t), 200, "an old session stopped working");
      assert.ok(near((await sess(t)).e, Date.now() + 7 * DAY), "not moved to the 7-day rule");
      const u = await tokenFor("9300000606");
      await setSess(u, "created_at = now() - interval '25 days', expires_at = created_at + interval '30 days'"); // 5 days left
      assert.equal(await me(u), 200);
      const s = await sess(u);
      assert.ok(near(s.e, Number(s.c) + 30 * DAY), "extended beyond 30 days from login");
    });
    await test("SEC-04: Log out of all devices ends this customer's sessions only — never another customer's or CRM staff sessions", async () => {
      const a1 = await tokenFor("9300000607");
      const a2 = await tokenFor("9300000607");
      const b = await tokenFor("9300000608");
      const [{ id: aId }] = await stack.sql("select id from users where phone = '9300000607'");
      const staffHash = hashOf(`staff-session-${Date.now()}`);
      await stack.sql(`insert into sessions (token_hash, user_id, expires_at, kind) values ('${staffHash}', '${aId}', now() + interval '1 day', 'staff')`);
      assert.equal((await call("POST", "/auth/logout-all", null)).status, 401, "works without a login");
      assert.equal((await call("POST", "/auth/logout-all", null, a1)).status, 200);
      assert.deepEqual([await me(a1), await me(a2), await me(b)], [401, 401, 200]);
      assert.equal((await stack.sql(`select count(*)::int as n from sessions where token_hash = '${staffHash}'`))[0].n, 1, "a staff session was deleted");
      await stack.sql(`delete from sessions where token_hash = '${staffHash}'`);
    });
    await test("SEC-04: a normal logout ends only this device", async () => {
      await stack.restartApi();
      const a = await tokenFor("9300000609");
      const b = await tokenFor("9300000609");
      assert.equal((await call("POST", "/auth/logout", null, a)).status, 200);
      assert.deepEqual([await me(a), await me(b)], [401, 200]);
    });
    await test("SEC-04: with the database down a valid session gets 503, never 401, and works again afterwards", async () => {
      const t = await tokenFor("9300000610");
      await stack.stopDb();
      try {
        assert.equal(await me(t), 503);
      } finally {
        await stack.startDb();
      }
      assert.equal(await me(t), 200);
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

        /* ---------- 3.2: account activity on the server (I2, F9, SEC-07) — browser ---------- */
        const siteLogin = async (p, phone, { next = "/dashboard", whatsapp = false } = {}) => {
          await p.goto(`${site.url}/login?next=${encodeURIComponent(next)}`);
          await p.fill("#l-name", "Activity Person"); await p.fill("#l-contact", phone);
          if (whatsapp) await p.getByLabel(/Send loan updates on WhatsApp/).check();
          await p.getByRole("button", { name: /Send OTP/ }).click(); await p.getByRole("button", { name: "Fill it" }).click();
          await p.getByRole("button", { name: /Verify & continue/ }).click(); await p.waitForURL((u) => !u.pathname.startsWith("/login"));
        };
        const storage = (p) => p.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])));
        const serverLists = async (phone) => (await stack.sql(`select a.searches, a.saved, a.compares, a.callbacks from activities a join users u on u.id = a.user_id where u.phone = '${phone}'`))[0] ?? { searches: [], saved: [], compares: [], callbacks: [] };
        const profileOf = async (phone) => (await stack.sql(`select profile from users where phone = '${phone}'`))[0]?.profile ?? {};
        const until = async (fn, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(150)) if (await fn()) return true; return false; };
        const saveFirstOffer = async (p) => {
          const card = p.locator("li.offer-card").first();
          const name = (await card.locator("h3").textContent()).trim();
          await card.getByRole("button", { name: /^Save .* offer$/ }).click();
          return name;
        };

        await test("I2: a search, a saved offer and a comparison made on one browser appear on another after login", async () => {
          await stack.restartApi();
          const a = await newPage();
          await siteLogin(a, "9300000301", { next: HOME }); await offersReady(a);
          const lender = await saveFirstOffer(a);
          for (const box of await a.getByRole("checkbox", { name: "Add to compare" }).all().then((x) => x.slice(0, 2))) await box.check();
          await a.getByRole("button", { name: /^Compare \(2\)/ }).click();
          assert.ok(await until(async () => { const l = await serverLists("9300000301"); return l.searches.length === 1 && l.saved.length === 1 && l.compares.length === 1; }), "not saved on the server");
          assert.equal(Object.keys(await storage(a)).filter((k) => k.startsWith("avodah.activity.")).length, 0, "logged-in activity written to browser storage");
          const b = await newPage();
          await siteLogin(b, "9300000301", { next: "/dashboard?tab=saved" });
          await b.getByText(lender).first().waitFor();
          await b.goto(site.url + "/dashboard?tab=searches"); await b.getByText(/34 offers|offers · best/).first().waitFor();
          assert.deepEqual([...a.errors, ...b.errors], []);
          await a.context().close(); await b.context().close();
        });

        await test("I2: guest activity is merged once at login — a lost answer is retried without duplicates", async () => {
          await stack.restartApi();
          const g = await newPage();
          await g.goto(site.url + HOME); await offersReady(g);
          await saveFirstOffer(g);
          const guest = JSON.parse((await storage(g))["avodah.activity.guest"]);
          assert.deepEqual([guest.searches.length, guest.saved.length], [1, 1]);
          let merges = 0;
          await g.route("**/api/me/activity/merge", async (r) => { merges++; if (merges === 1) { await r.fetch(); return r.fulfill({ status: 504, body: "" }); } return r.continue(); });
          await siteLogin(g, "9300000302");
          assert.ok(await until(() => merges === 1));
          assert.ok((await storage(g))["avodah.activity.guest"], "guest copy removed although the answer was lost");
          await g.reload(); // the merge runs again: the server matches items by identity
          assert.ok(await until(async () => !(await storage(g))["avodah.activity.guest"]), "guest copy not removed after a confirmed merge");
          let l = await serverLists("9300000302");
          assert.deepEqual([l.searches.length, l.saved.length], [1, 1]);
          await g.goto(site.url + "/dashboard?tab=profile"); await g.getByRole("button", { name: /Log out/ }).first().click(); await wait(500);
          await siteLogin(g, "9300000302"); await wait(1000);
          l = await serverLists("9300000302");
          assert.deepEqual([l.searches.length, l.saved.length], [1, 1], "logging in again duplicated the activity");
          await g.context().close();
        });

        await test("I2 / 30-day window: own old copy merged at login; others kept during the window and purged after it", async () => {
          await stack.restartApi();
          const p = await newPage();
          await p.goto(site.url + "/");
          assert.ok(Number((await storage(p))["avodah.legacyMigrationStart"]) > 0, "the window was not started");
          await p.evaluate(() => {
            localStorage.setItem("avodah.legacyMigrationStart", String(Date.now() - 5 * 864e5)); // day 5
            localStorage.setItem("avodah.activity.9300000303", JSON.stringify({ searches: [{ query: "?q=legacy-own", ts: Date.now() }] }));
            localStorage.setItem("avodah.activity.9300000998", JSON.stringify({ searches: [{ query: "?q=legacy-other", income: 1800000, ts: Date.now() }] }));
          });
          await siteLogin(p, "9300000303");
          assert.ok(await until(async () => !(await storage(p))["avodah.activity.9300000303"]), "own old copy not removed");
          assert.ok((await storage(p))["avodah.activity.9300000998"], "another customer's old copy deleted during the window");
          assert.deepEqual((await serverLists("9300000303")).searches.map((x) => x.query), ["?q=legacy-own"]);
          await p.context().close();

          const q = await newPage(); // a guest, after the window
          await q.goto(site.url + "/");
          await q.evaluate(() => {
            const set = (k, v) => localStorage.setItem(k, v);
            set("avodah.legacyMigrationStart", String(Date.now() - 31 * 864e5)); // day 31
            set("avodah.activity.9300000998", JSON.stringify({ searches: [{ query: "?q=legacy-other", ts: 1 }] }));
            set("avodah.activity.someone@example.com", JSON.stringify({ saved: [{ key: "home:sbi", ts: 1 }] }));
            set("avodah.activity.guest", JSON.stringify({ searches: [{ query: "?q=guest-kept", ts: 1 }] }));
            set("avodah.activity.demo", JSON.stringify({ searches: [] }));
            set("avodah.activity.notes", "not an old copy");
            set("avodah.chunkReload", "1");
          });
          await q.reload(); await q.getByRole("heading", { level: 1 }).first().waitFor();
          const left = await storage(q);
          assert.ok(!left["avodah.activity.9300000998"] && !left["avodah.activity.someone@example.com"], "old copies not purged after 30 days");
          for (const k of ["avodah.activity.guest", "avodah.activity.demo", "avodah.activity.notes", "avodah.chunkReload", "avodah.legacyMigrationStart"]) assert.ok(left[k], `${k} was removed`);
          assert.deepEqual((await serverLists("9300000303")).searches.map((x) => x.query), ["?q=legacy-own"], "server data changed by the purge");
          await q.context().close();
        });

        await test("SEC-07: logout leaves none of the customer's data in browser storage, and keeps guest activity", async () => {
          const p = await newPage();
          await siteLogin(p, "9300000304", { next: HOME }); await offersReady(p);
          await p.goto(site.url + "/dashboard?tab=profile"); await p.getByRole("button", { name: /Log out/ }).first().waitFor();
          // Written after the last page load (a logged-in page load would merge the guest copy): logout alone is tested.
          await p.evaluate(() => {
            localStorage.setItem("avodah.activity.9300000304", JSON.stringify({ searches: [{ query: "?q=own-old", income: 1800000, ts: Date.now() }] }));
            localStorage.setItem("avodah.activity.guest", JSON.stringify({ searches: [{ query: "?q=guest", ts: 1 }] })); // e.g. a merge that failed
          });
          await p.getByRole("button", { name: /Log out/ }).first().click();
          await p.waitForFunction(() => !localStorage.getItem("avodah.session"));
          const left = await storage(p);
          assert.ok(!Object.entries(left).some(([k, v]) => /9300000304/.test(k + v)), `phone left in: ${Object.keys(left)}`);
          assert.ok(!left["avodah.token"] && !left["avodah.session"]);
          assert.equal(left["avodah.activity.guest"], JSON.stringify({ searches: [{ query: "?q=guest", ts: 1 }] }), "guest activity changed");
          await p.context().close();
        });

        await test("F9: WhatsApp consent is saved only from an explicit choice; an existing No is never overwritten", async () => {
          await stack.restartApi();
          const p = await newPage();
          await siteLogin(p, "9300000305"); await wait(1500); // unticked
          assert.equal("whatsappPref" in await profileOf("9300000305"), false, "consent saved from an unticked box");
          await p.goto(site.url + "/dashboard?tab=profile"); await p.locator("input[name=city]").waitFor();
          assert.equal(await p.getByLabel("Get updates on WhatsApp").inputValue(), "", "dropdown pre-set without a choice");
          await p.fill("input[name=city]", "Pune"); await p.getByRole("button", { name: "Save personal details" }).click(); await p.getByText("Personal details saved").waitFor();
          let profile = await profileOf("9300000305");
          assert.deepEqual([profile.city, "whatsappPref" in profile], ["Pune", false], "saving another field recorded consent");
          for (const choice of ["No", "Yes"]) {
            await p.getByText("Personal details saved").waitFor({ state: "hidden" });
            await p.getByLabel("Get updates on WhatsApp").selectOption(choice); await p.getByRole("button", { name: "Save personal details" }).click(); await p.getByText("Personal details saved").waitFor();
            assert.equal((await profileOf("9300000305")).whatsappPref, choice);
          }
          await p.context().close();

          const q = await newPage();
          await siteLogin(q, "9300000306", { whatsapp: true });
          assert.ok(await until(async () => (await profileOf("9300000306")).whatsappPref === "Yes"), "an explicit tick was not saved");
          await q.context().close();

          await tokenFor("9300000307");
          await stack.sql(`update users set profile = profile || '{"whatsappPref":"No"}' where phone = '9300000307'`);
          const r = await newPage();
          await siteLogin(r, "9300000307"); await wait(1500);
          assert.equal((await profileOf("9300000307")).whatsappPref, "No", "an existing No was overwritten");
          await r.context().close();
        });

        await test("I2: a callback requested while logged in shows once on the dashboard", async () => {
          await stack.restartApi();
          const p = await newPage();
          await siteLogin(p, "9300000308", { next: "/support" });
          for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 600); await wait(40); }
          const f = p.locator("main form").last();
          await f.locator("input[name=name]").fill("Once Only"); await f.locator("input[name=phone]").fill("9300000308");
          await f.getByRole("button", { name: /Call me back/ }).click(); await p.getByText(/will call you shortly/).waitFor({ timeout: 20000 });
          await wait(1000);
          assert.equal((await serverLists("9300000308")).callbacks.length, 1);
          await p.goto(site.url + "/dashboard?tab=requests"); await p.getByText("Callback for Once Only").first().waitFor(); await wait(1000);
          assert.equal(await p.getByText("Callback for Once Only").count(), 1, "the request is shown twice");
          await p.context().close();
        });

        await test("F10: the Requests tab shows each CRM status label, 'In progress' for an unknown one, hides deleted requests and keeps them after Clear activity", async () => {
          const p = await newPage();
          await siteLogin(p, "9300000704");
          const uid = await userIdOf("9300000704");
          const LABELS = { new: "New request", contacted: "Contacted", interested: "Interested", docs_pending: "Documents pending", qualified: "Qualified", converted: "Converted", lost: "Request closed" };
          for (const st of Object.keys(LABELS)) await addLead({ name: `S-${st}`, phone: "9300000704", user_id: uid, status: st });
          await addLead({ name: "S-gone", phone: "9300000704", user_id: uid, status: "contacted", deleted_at: new Date() });
          const badge = async (name) => (await p.locator("li", { hasText: `Callback for ${name}` }).locator("span").last().textContent()).trim();
          const badges = async () => {
            await p.goto(site.url + "/dashboard?tab=requests"); await p.getByText("Callback for S-new").waitFor();
            return Object.fromEntries(await Promise.all(Object.keys(LABELS).map(async (st) => [st, await badge(`S-${st}`)])));
          };
          assert.deepEqual(await badges(), LABELS);
          assert.equal(await p.getByText("Callback for S-gone").count(), 0, "a deleted request is shown");
          // A status the CRM may add later: its own check rejects unknown values today, so the API reply is changed in the browser.
          await p.route("**/api/me/activity", async (r) => {
            if (r.request().method() !== "GET") return r.continue();
            const res = await r.fetch(); const body = await res.json();
            body.requests[0] = { ...body.requests[0], name: "S-future", status: "on_hold" };
            await r.fulfill({ response: res, json: body });
          });
          await p.goto(site.url + "/dashboard?tab=requests"); await p.getByText("Callback for S-future").waitFor();
          assert.equal(await badge("S-future"), "In progress");
          await p.unroute("**/api/me/activity");
          // Clear activity names only searches, saved offers and comparisons — and the requests stay, with their status.
          await p.goto(site.url + "/dashboard?tab=profile");
          const privacy = (await p.getByText(/^Clear your searches/).textContent()).trim();
          assert.match(privacy, /searches, saved offers and comparisons/);
          assert.doesNotMatch(privacy, /request history/);
          await p.getByRole("button", { name: /Clear activity/ }).click(); await p.getByRole("button", { name: "Yes, clear" }).click(); await wait(800);
          assert.deepEqual(await badges(), LABELS);
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("I2: if the dashboard's activity can't load, an error with Try again is shown and recovers", async () => {
          const p = await newPage();
          await siteLogin(p, "9300000309", { next: "/" });
          await p.route("**/api/me/activity", (r) => (r.request().method() === "GET" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Something went wrong"}' }) : r.continue()));
          await p.goto(site.url + "/dashboard");
          await p.getByRole("alert").filter({ hasText: "We couldn’t load your searches and saved offers" }).waitFor();
          await p.unroute("**/api/me/activity");
          await p.getByRole("button", { name: "Try again" }).click();
          await p.getByRole("alert").filter({ hasText: "We couldn’t load your searches" }).waitFor({ state: "detached" });
          await p.context().close();
        });

        await test("I2: the offline development demo still works, keeping its data in this browser only", async () => {
          const p = await newPage();
          await p.route("**/api/auth/otp", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' }));
          await p.goto(`${site.url}/login?next=${encodeURIComponent("/dashboard?tab=profile")}`);
          await p.fill("#l-name", "Demo Person"); await p.fill("#l-contact", "9300000310");
          await p.getByRole("button", { name: /Send OTP/ }).click(); await p.getByText(/Demo mode/).waitFor();
          for (let i = 1; i <= 6; i++) await p.getByLabel(`Digit ${i}`).fill(String(i));
          await p.getByRole("button", { name: /Verify & continue/ }).click(); await p.waitForURL((u) => u.pathname === "/dashboard");
          await p.fill("input[name=city]", "Demo City"); await p.getByRole("button", { name: "Save personal details" }).click(); await p.getByText("Personal details saved").waitFor();
          const demo = JSON.parse((await storage(p))["avodah.activity.demo"]);
          assert.equal(demo.profile.city, "Demo City");
          assert.equal((await stack.sql("select count(*)::int as n from users where phone = '9300000310'"))[0].n, 0, "the demo reached the server");
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("I5: both forms show the duplicate message, show no success screen and stay usable", async () => {
          await stack.restartApi();
          assert.equal((await callback("9300000410")).status, 201); // an open lead for this number already exists
          const p = await newPage();
          await p.goto(site.url + "/support");
          for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 600); await wait(40); }
          const f = p.locator("main form").last();
          await f.locator("input[name=name]").fill("Second Try"); await f.locator("input[name=phone]").fill("9300000410");
          await f.getByRole("button", { name: /Call me back/ }).click();
          await f.locator("#cb-err").filter({ hasText: DUP }).waitFor({ timeout: 20000 });
          assert.equal(await p.getByText(/will call you shortly/).count(), 0, "success screen shown");
          assert.ok(await f.getByRole("button", { name: /Call me back/ }).isEnabled(), "form stuck");

          await p.goto(site.url + "/credit-score"); await wait(1200);
          await p.fill("input[name=name]", "Second Try"); await p.fill("input[name=phone]", "9300000410"); await p.fill("input[name=pan]", "ABCDE1234F");
          await p.locator("input[name=consent]").check(); await p.getByRole("button", { name: /Get my free report/ }).click();
          await p.getByRole("alert").filter({ hasText: "You can discuss your credit-report request" }).waitFor({ timeout: 20000 });
          assert.equal(await p.getByText("Request received").count(), 0, "success screen shown");
          assert.ok(await p.getByRole("button", { name: /Get my free report/ }).isEnabled(), "form stuck");
          assert.equal(await leadCount("9300000410"), 1);
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("SEC-04: a device whose session ended elsewhere drops its token on its next API call and shows the logged-out state", async () => {
          await stack.restartApi();
          const p = await newPage();
          await siteLogin(p, "9300000611", { next: HOME }); await offersReady(p);
          assert.equal((await call("POST", "/auth/logout-all", null, await tokenFor("9300000611"))).status, 200); // from another device
          await p.locator("li.offer-card").first().getByRole("button", { name: /^Save .* offer$/ }).click(); // an API call with the old token
          await p.waitForFunction(() => !localStorage.getItem("avodah.token") && !localStorage.getItem("avodah.session"), null, { timeout: 10000 });
          await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).waitFor();
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("SEC-04 (INT-D03 race): a session that ended before the page loads is logged out completely on load", async () => {
          await stack.restartApi();
          const p = await newPage();
          await siteLogin(p, "9300000613");
          const token = await p.evaluate(() => localStorage.getItem("avodah.token"));
          await p.evaluate(() => localStorage.setItem("avodah.activity.guest", JSON.stringify({ searches: [{ query: "?q=guest-kept", ts: 1 }] })));
          await setSess(token, "expires_at = now() - interval '1 minute'"); // ended while the site was closed
          await p.goto(site.url + "/"); // the first API call during page load answers 401, before the app's listener exists
          await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).waitFor({ timeout: 15000 });
          const left = await storage(p);
          assert.equal(left["avodah.token"], undefined, "token left");
          assert.equal(left["avodah.session"], undefined, "session entry left");
          assert.equal(left["avodah.activity.guest"], JSON.stringify({ searches: [{ query: "?q=guest-kept", ts: 1 }] }), "guest activity changed");
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("SEC-04: a logged-out visitor is not treated as an ended session", async () => {
          const p = await newPage();
          await p.goto(site.url + "/");
          await p.evaluate(() => localStorage.setItem("avodah.activity.guest", JSON.stringify({ searches: [{ query: "?q=visitor", ts: 1 }] })));
          await p.reload(); await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Login" }).waitFor();
          assert.equal((await storage(p))["avodah.activity.guest"], JSON.stringify({ searches: [{ query: "?q=visitor", ts: 1 }] }));
          assert.deepEqual(p.errors, []);
          await p.context().close();
        });

        await test("SEC-04: Dashboard → Log out of all devices asks first, then ends every device's session", async () => {
          await stack.restartApi();
          const p = await newPage();
          await siteLogin(p, "9300000612", { next: "/dashboard?tab=profile" });
          const other = await tokenFor("9300000612");
          await p.getByRole("button", { name: "Log out of all devices" }).click();
          await p.getByRole("button", { name: "Cancel" }).last().click(); // asking first: cancelling keeps everyone logged in
          assert.equal(await me(other), 200);
          await p.getByRole("button", { name: "Log out of all devices" }).click();
          await p.getByRole("button", { name: "Yes, log out everywhere" }).click();
          await p.waitForURL((u) => u.pathname === "/login");
          assert.equal(await me(other), 401, "the other device is still logged in");
          assert.equal(await p.evaluate(() => localStorage.getItem("avodah.token")), null);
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
