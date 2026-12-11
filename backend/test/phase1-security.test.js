// Phase 1 security fixes — regression tests. Throwaway in-memory PostgreSQL only (harness.js); never Neon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { NEEDS_CRM, captchaOn, startStack, within } from "./harness.js";

const BACKEND = fileURLToPath(new URL("..", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** Runs src/server.js with exactly `env` (+PATH) and returns { code, out } once it exits (or null if still running after `ms`). */
function runServer(env, ms = 15000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["src/server.js"], { cwd: BACKEND, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: "0", ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => { child.kill(); resolve(null); }, ms);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}
const NO_DB = "postgresql://postgres:postgres@127.0.0.1:1/none"; // the guards must refuse before any connection

/* ---------- S1 / S4: startup configuration guards (no database needed) ---------- */
test("S1: OTP_DEMO=true with NODE_ENV=production refuses to start", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, OTP_DEMO: "true", NODE_ENV: "production", TURNSTILE_SECRET_KEY: "0x-real" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /OTP_DEMO=true is only allowed with NODE_ENV=development/);
});
test("S1: OTP_DEMO=true with NODE_ENV unset refuses to start (fail closed)", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, OTP_DEMO: "true" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /OTP_DEMO=true is only allowed/);
});
// A1: demo login only against a local database. Unreachable addresses: .invalid never resolves, nothing listens on port 1.
const REMOTE_DB = "postgresql://user:secret@db.example.invalid:5432/shared?sslmode=require";
const noSecrets = (out) => assert.doesNotMatch(out, /secret|example\.invalid|PostgreSQL connected/); // no URL, no connection
const DEMO_REFUSED = /OTP_DEMO=true with a database that isn't local is only allowed for the internal test contacts in OTP_DEMO_CONTACTS — /;
test("A1: OTP_DEMO=true under development with a remote database and no OTP_DEMO_CONTACTS refuses to start, before connecting", async () => {
  const r = await runServer({ DATABASE_URL: REMOTE_DB, OTP_DEMO: "true", NODE_ENV: "development" });
  assert.equal(r?.code, 1);
  assert.match(r.out, DEMO_REFUSED);
  assert.match(r.out, /DATABASE_URL does not point at a database on this computer \(localhost, 127\.0\.0\.1 or ::1\) and OTP_DEMO_CONTACTS is empty/);
  noSecrets(r.out);
});
test("A1: OTP_DEMO=true with a localhost URL whose ?host= points elsewhere refuses to start", async () => {
  const r = await runServer({ DATABASE_URL: "postgresql://user:secret@localhost:1/db?host=db.example.invalid", OTP_DEMO: "true", NODE_ENV: "development" });
  assert.equal(r?.code, 1);
  assert.match(r.out, DEMO_REFUSED);
  assert.match(r.out, /DATABASE_URL sets the host in a query parameter/);
  noSecrets(r.out);
});
test("A1: a remote database with an empty or blank OTP_DEMO_CONTACTS refuses to start", async () => {
  for (const list of ["", " , "]) {
    const r = await runServer({ DATABASE_URL: REMOTE_DB, OTP_DEMO: "true", NODE_ENV: "development", OTP_DEMO_CONTACTS: list });
    assert.equal(r?.code, 1, JSON.stringify(list));
    assert.match(r.out, /OTP_DEMO_CONTACTS is empty/, JSON.stringify(list));
    noSecrets(r.out);
  }
});
test("A1: a remote database with an invalid OTP_DEMO_CONTACTS entry refuses to start, without printing the entries", async () => {
  const r = await runServer({ DATABASE_URL: REMOTE_DB, OTP_DEMO: "true", NODE_ENV: "development", OTP_DEMO_CONTACTS: "9876504001, 98765, qa@example.in" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /an entry that is not a 10-digit mobile number or an email address/);
  assert.doesNotMatch(r.out, /9876504001|98765|qa@example/);
  noSecrets(r.out);
});
test("A1: a remote database with a valid OTP_DEMO_CONTACTS passes the check in restricted mode (and only fails on connecting)", async () => {
  const r = await runServer({ DATABASE_URL: REMOTE_DB, OTP_DEMO: "true", NODE_ENV: "development", OTP_DEMO_CONTACTS: "9876504001, Demo.Tester@Example.com" });
  assert.equal(r?.code, 1); // .invalid can't be reached
  assert.doesNotMatch(r.out, /Refusing to start/);
  assert.match(r.out, /Demo login is limited to the 2 contact\(s\) in OTP_DEMO_CONTACTS/);
  assert.match(r.out, /Could not start — PostgreSQL error/);
  assert.doesNotMatch(r.out, /9876504001|demo\.tester/i, "allowlisted contacts printed");
});
test("A1: OTP_DEMO=true with a local database passes the check (and only fails on connecting)", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, OTP_DEMO: "true", NODE_ENV: "development" });
  assert.equal(r?.code, 1);
  assert.doesNotMatch(r.out, /Refusing to start/);
  assert.match(r.out, /Could not start — PostgreSQL error/);
});
test("A1: OTP_DEMO=false with a remote database has no demo refusal (development unchanged)", async () => {
  const r = await runServer({ DATABASE_URL: REMOTE_DB, OTP_DEMO: "false", NODE_ENV: "development" });
  assert.equal(r?.code, 1); // .invalid can't be reached
  assert.doesNotMatch(r.out, /Refusing to start/);
  assert.match(r.out, /Could not start — PostgreSQL error/);
});
// A4: TRUST_PROXY must be a whole number. Development mode and an unreachable local database: an accepted value gets past
// every startup check and fails only on connecting; a refused one stops with the TRUST_PROXY message first.
const withProxy = (value) => runServer({ DATABASE_URL: NO_DB, NODE_ENV: "development", ...(value !== undefined && { TRUST_PROXY: value }) });
test("A4: TRUST_PROXY unset, 0, 1 or a larger whole number is accepted", async () => {
  for (const value of [undefined, "0", "1", "3"]) {
    const r = await withProxy(value);
    assert.equal(r?.code, 1, String(value));
    assert.doesNotMatch(r.out, /TRUST_PROXY/, String(value));
    assert.match(r.out, /Could not start — PostgreSQL error/, String(value));
  }
});
test("A4: TRUST_PROXY true, yes, -1, 1.5, empty or other text refuses to start", async () => {
  const bad = ["true", "yes", "-1", "1.5", "one", " 1", "NaN", ""];
  for (const value of bad) {
    const r = await withProxy(value);
    assert.equal(r?.code, 1, JSON.stringify(value));
    assert.match(r.out, /TRUST_PROXY must be a whole number/, JSON.stringify(value));
    assert.doesNotMatch(r.out, /PostgreSQL/, JSON.stringify(value)); // refused before connecting
  }
});
test("S4: production without a captcha secret refuses to start", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, NODE_ENV: "production" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /you need your real TURNSTILE_SECRET_KEY/);
});
test("S4: NODE_ENV unset without a captcha secret also refuses to start (fail closed)", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB });
  assert.equal(r?.code, 1);
  assert.match(r.out, /you need your real TURNSTILE_SECRET_KEY/);
});
test("SEC-08: a real captcha secret with a localhost-only CORS_ORIGIN refuses to start", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, NODE_ENV: "production", TURNSTILE_SECRET_KEY: "0x-real", CORS_ORIGIN: "http://localhost:5173" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /set CORS_ORIGIN to your site's origins/);
});
test("S4: production with Cloudflare's test captcha key refuses to start", async () => {
  const r = await runServer({ DATABASE_URL: NO_DB, NODE_ENV: "production", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" });
  assert.equal(r?.code, 1);
  assert.match(r.out, /TURNSTILE_SECRET_KEY/);
});

/* ---------- D2: the website does not migrate on startup ---------- */
test("D2: starting the API against an empty database creates no tables and runs no migrations", async () => {
  const db = await PGlite.create();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
  await server.start();
  const child = spawn(process.execPath, ["src/server.js"], { cwd: BACKEND, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: "0", NODE_ENV: "development", DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`, PG_POOL_MAX: "1" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  try {
    for (let i = 0; i < 100 && !/AvodahLoans API on/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(out, /AvodahLoans API on/);
    const { rows } = await db.query("select to_regclass('drizzle.__drizzle_migrations') as m, to_regclass('public.users') as u");
    assert.deepEqual(rows[0], { m: null, u: null });
  } finally {
    child.kill();
    await within(server.stop());
    await within(db.close());
  }
});

if (NEEDS_CRM) test("Phase 1 API regression tests", { skip: NEEDS_CRM }, () => {});
else {
  /* ---------- demo login off (the default) ---------- */
  const off = await startStack({ env: { OTP_DEMO: "" } });
  const call = (stack, method, path, body, token) =>
    fetch(stack.apiUrl + path, { method, headers: { ...(body && { "Content-Type": "application/json" }), ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null), headers: r.headers }));
  const CAPTCHA = "XXXX.DUMMY.TOKEN.XXXX";
  try {
    await test("S1: with OTP_DEMO unset, no code is returned and any 6 digits are refused", async () => {
      const s = await call(off, "POST", "/auth/otp", { phone: "9100000001", captchaToken: CAPTCHA });
      assert.equal(s.status, 200);
      assert.equal(s.json.devOtp, undefined);
      const v = await call(off, "POST", "/auth/verify", { phone: "9100000001", otp: "000000", name: "Demo Off" });
      assert.equal(v.status, 400);
    });
    await test("SEC-02: wrong guesses carry over to a resent code; a code out of tries can't be replaced until it expires", async () => {
      await off.restartApi();
      const phone = "9100000002";
      await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA });
      for (let i = 0; i < 4; i++) assert.equal((await call(off, "POST", "/auth/verify", { phone, otp: String(111110 + i) })).status, 400);
      await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA }); // resend
      const [{ tries }] = await off.sql(`select tries from otps where identifier = '${phone}'`);
      assert.equal(tries, 4, "resending must not reset the counter");
      await off.sql(`update otps set code_hash = '${sha("246810")}' where identifier = '${phone}'`);
      assert.equal((await call(off, "POST", "/auth/verify", { phone, otp: "135791" })).status, 400); // 5th wrong guess: out of tries
      assert.equal((await call(off, "POST", "/auth/verify", { phone, otp: "246810" })).status, 400, "even the right code is refused once out of tries");
      const resend = await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA });
      assert.equal(resend.status, 429);
      assert.match(resend.json.error, /Too many incorrect codes — try again in [1-5] minutes?/); // until the code expires (≤ 5 min)
      await off.sql(`update otps set expires_at = now() - interval '1 second' where identifier = '${phone}'`); // the code expires
      const fresh = await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA });
      assert.equal(fresh.status, 200, "after expiry a new code with fresh tries is issued");
      const [{ tries: after }] = await off.sql(`select tries from otps where identifier = '${phone}'`);
      assert.equal(after, 0);
    });
    await test("SEC-02: junk requests without a valid captcha can't use up a number's code allowance", { skip: captchaOn ? false : "needs the captcha (TEST_CAPTCHA=off)" }, async () => {
      await off.restartApi();
      const phone = "9100000004";
      for (let i = 0; i < 4; i++) assert.equal((await call(off, "POST", "/auth/otp", { phone })).status, 400); // no captcha token
      const real = await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA });
      assert.equal(real.status, 200, "the real user must still get a code (the per-number limits count only codes sent)");
    });
    await test("SEC-02: the right code still works within the attempt limit", async () => {
      await off.restartApi(); // fresh per-IP counters
      const phone = "9100000003";
      assert.equal((await call(off, "POST", "/auth/otp", { phone, captchaToken: CAPTCHA })).status, 200);
      await off.sql(`update otps set code_hash = '${sha("246810")}' where identifier = '${phone}'`);
      assert.equal((await call(off, "POST", "/auth/verify", { phone, otp: "135791" })).status, 400);
      const ok = await call(off, "POST", "/auth/verify", { phone, otp: "246810", name: "Real User" });
      assert.equal(ok.status, 200);
      assert.ok(ok.json.token);
    });
  } finally {
    await off.stop();
  }

  /* ---------- development stack (demo login on, as `npm run dev`) ---------- */
  const dev = await startStack();
  const login = async (phone, name = "Phase One") => (await call(dev, "POST", "/auth/verify", { phone, otp: "000000", name })).json?.token;
  try {
    await test("S1: under NODE_ENV=development with OTP_DEMO=true the dev login still works", async () => {
      const s = await call(dev, "POST", "/auth/otp", { phone: "9100000010", captchaToken: CAPTCHA });
      assert.match(s.json.devOtp, /^\d{6}$/);
      assert.ok(await login("9100000010"));
    });

    await test("S8/INT-04: a CRM staff session token is refused by the website API", async () => {
      await dev.restartApi();
      await dev.sql("insert into roles (id, name) values ('phase1_staff', 'Phase 1 staff') on conflict do nothing");
      const [u] = await dev.sql("insert into users (email, name, role_id) values ('staff.p1@example.com', 'Staff User', 'phase1_staff') returning id");
      const token = randomBytes(32).toString("hex");
      await dev.sql(`insert into sessions (token_hash, user_id, kind, expires_at) values ('${sha(token)}', '${u.id}', 'staff', now() + interval '1 hour')`);
      assert.equal((await call(dev, "GET", "/auth/me", null, token)).status, 401);
      assert.equal((await call(dev, "PATCH", "/me/profile", { city: "Hacked" }, token)).status, 401);
    });
    await test("S8: a staff email cannot log in to the website as a customer", async () => {
      const r = await call(dev, "POST", "/auth/verify", { email: "staff.p1@example.com", otp: "000000", name: "Not Staff" });
      assert.equal(r.status, 403);
      const [u] = await dev.sql("select name from users where email = 'staff.p1@example.com'");
      assert.equal(u.name, "Staff User", "the staff account must not be renamed");
    });
    for (const status of ["suspended", "pending"]) {
      await test(`S8: a ${status} customer's session stops working and they cannot log in again`, async () => {
        const phone = status === "suspended" ? "9100000011" : "9100000012";
        const token = await login(phone);
        assert.equal((await call(dev, "GET", "/auth/me", null, token)).status, 200);
        await dev.sql(`update users set status = '${status}' where phone = '${phone}'`);
        assert.equal((await call(dev, "GET", "/auth/me", null, token)).status, 401);
        assert.equal((await call(dev, "POST", "/auth/verify", { phone, otp: "000000" })).status, 403);
      });
    }
    await test("S8: an active customer logs in and uses the API as before", async () => {
      const token = await login("9100000013");
      const me = await call(dev, "GET", "/auth/me", null, token);
      assert.equal(me.status, 200);
      assert.equal(me.json.user.phone, "9100000013");
    });

    await test("SEC-03: customers cannot set CRM-only profile fields; their own fields still save", async () => {
      await dev.restartApi();
      const token = await login("9100000020");
      const bad = await call(dev, "PATCH", "/me/profile", { aadhaarLast4: "0000", state: "Goa" }, token);
      assert.equal(bad.status, 400);
      assert.match(bad.json.error, /can't be changed here/);
      const good = await call(dev, "PATCH", "/me/profile", { city: "Pune", pan: "abcde1234f", employment: { company: "Infosys", monthlySalary: "80000", updatedAt: Date.now() } }, token);
      assert.equal(good.status, 200);
      assert.equal(good.json.profile.pan, "ABCDE1234F");
    });

    const offer = { id: "sbi", name: "State Bank of India", type: "home", loanAmount: 3500000, tenureMonths: 240, emp: "salaried", pincode: "400001" };
    await test("S2: the server prices the application; browser-sent rate, EMI and lender name are ignored", async () => {
      const token = await login("9100000030");
      const r = await call(dev, "POST", "/applications", { ...offer, name: "Fake Bank", rate: 0.01, emi: 1 }, token);
      assert.equal(r.status, 201);
      const m = 7.5 / 1200, f = (1 + m) ** 240;
      assert.deepEqual([r.json.name, r.json.rate, r.json.emi], ["State Bank of India", 7.5, Math.round((3500000 * m * f) / (f - 1))]);
    });
    await test("S2: unknown lenders, products the lender doesn't offer and inactive lenders are refused", async () => {
      const token = await login("9100000031");
      assert.equal((await call(dev, "POST", "/applications", { ...offer, id: "no-such-bank" }, token)).status, 400);
      assert.equal((await call(dev, "POST", "/applications", { ...offer, id: "muthoot" }, token)).status, 400); // gold only
      await dev.sql("update lenders set active = false where id = 'boi'"); // throwaway copy of the demo data
      try {
        assert.equal((await call(dev, "POST", "/applications", { ...offer, id: "boi" }, token)).status, 400);
      } finally {
        await dev.sql("update lenders set active = true where id = 'boi'");
      }
    });
    await test("S2: amounts and tenures outside the loan type's and the product's limits are refused", async () => {
      const token = await login("9100000032");
      const cases = [
        { loanAmount: 1000 }, // below the home-loan minimum
        { id: "southindian", loanAmount: 30000000 }, // above this lender's ₹2 Cr home-loan limit
        { tenureMonths: 7 }, // under a year
        { tenureMonths: 372 }, // 31 years
      ];
      for (const c of cases) assert.equal((await call(dev, "POST", "/applications", { ...offer, ...c }, token)).status, 400, JSON.stringify(c));
    });
    await test("INT-07: /api/offers applies the CRM's minimum annual income and product processing fee", async () => {
      await dev.sql(`update lenders set products = (select jsonb_agg(case when p->>'type' = 'home' then p || '{"minIncome": 5000000, "processingFee": "0.25% + GST"}'::jsonb else p end) from jsonb_array_elements(products) p) where id = 'hdfc'`);
      const r = await call(dev, "GET", "/offers?type=home&amount=3500000&tenure=20&income=1800000");
      const hdfc = r.json.offers.find((o) => o.id === "hdfc");
      assert.deepEqual([hdfc.eligible, hdfc.fee], [false, "0.25% + GST"]);
      const rich = (await call(dev, "GET", "/offers?type=home&amount=3500000&tenure=20&income=6000000")).json.offers.find((o) => o.id === "hdfc");
      assert.equal(rich.eligible, true);
    });

    await test("S6: API responses carry security headers and no X-Powered-By", async () => {
      const { headers } = await call(dev, "GET", "/health");
      assert.equal(headers.get("x-powered-by"), null);
      for (const h of ["content-security-policy", "strict-transport-security", "x-content-type-options", "x-frame-options", "referrer-policy"]) assert.ok(headers.get(h), h);
    });
  } finally {
    await dev.stop();
  }
}
