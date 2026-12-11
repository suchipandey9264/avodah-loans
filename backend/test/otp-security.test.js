// OTP security regression tests: parallel guesses, no code leak outside demo mode, email login, no code reuse.
// Self-contained: a throwaway in-memory PostgreSQL (PGlite) built from this repo's own migration (users, otps, sessions),
// and the real src/server.js. No CRM repo, no backend/.env, never Neon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { within } from "./harness.js";

const BACKEND = fileURLToPath(new URL("..", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const freePort = () => new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let db, pgServer, dbUrl;
const servers = [];

/** Starts src/server.js with exactly `env` against the throwaway database; resolves { url, logs } once healthy. */
async function startApi(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: BACKEND,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: String(port), DATABASE_URL: dbUrl, PG_POOL_MAX: "1", TRUST_PROXY: "1", ...env },
  });
  const logs = [];
  child.stdout.on("data", (d) => logs.push(String(d)));
  child.stderr.on("data", (d) => logs.push(String(d)));
  servers.push(child);
  const url = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${url}/health`)).ok) return { url, logs }; } catch { /* not up yet */ }
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`API did not start:\n${logs.join("")}`);
}

// Demo login off (OTP_DEMO=false), captcha off (development without a secret): the real code path, no shortcuts.
let API, LOGS;
before(async () => {
  db = await PGlite.create();
  await migrate(drizzle(db), { migrationsFolder: `${BACKEND}drizzle` });
  const port = await freePort();
  pgServer = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 10 });
  await pgServer.start();
  dbUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
  if (new URL(dbUrl).hostname !== "127.0.0.1") throw new Error("Refusing a non-local test database");
  ({ url: API, logs: LOGS } = await startApi({ NODE_ENV: "development", OTP_DEMO: "false", TURNSTILE_SECRET_KEY: "" }));
});
const extraDbs = []; // [PGlite, PGLiteSocketServer] pairs started by tests
after(async () => {
  for (const c of servers) c.kill();
  for (const [d, s] of extraDbs) { await within(s.stop()); await within(d.close()); }
  await within(pgServer?.stop());
  await within(db?.close());
});

let ipN = 0;
/** POST to the API from a fresh client IP each time (TRUST_PROXY=1), so the per-IP limits don't mix the tests up. */
const post = (path, body, { url = API, token } = {}) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.8.${Math.floor(++ipN / 250)}.${ipN % 250}`, ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  });
const verify = (contact, otp) => post("/auth/verify", { ...contact, otp });
/** Puts a known code in place for `id`, as /auth/otp would (tries kept unless given). */
const setCode = (id, code, { tries, expired = false } = {}) =>
  db.query(`insert into otps (identifier, code_hash, tries, expires_at) values ($1, $2, $3, now() + interval '${expired ? "-1 second" : "5 minutes"}')
            on conflict (identifier) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at${tries === undefined ? "" : ", tries = excluded.tries"}`,
  [id, sha(code), tries ?? 0]);
const otpRow = async (id) => (await db.query("select code_hash, tries from otps where identifier = $1", [id])).rows[0];
const LOCKED = "Code expired or too many attempts — request a new one";
const WRONG = "Incorrect code";
const errors = (rs) => rs.map((r) => r.json?.error);

/* ---------- parallel wrong guesses ---------- */
test("OTP: 10 wrong guesses at once use at most the code's 5 tries; the rest are refused, and so is the right code after", async () => {
  await setCode("9876502001", "111111");
  const rs = await Promise.all(Array.from({ length: 10 }, () => verify({ phone: "9876502001" }, "222222")));
  assert.ok(rs.every((r) => r.status === 400), rs.map((r) => r.status).join(","));
  assert.equal(errors(rs).filter((e) => e === WRONG).length, 5, errors(rs).join(" | "));
  assert.equal(errors(rs).filter((e) => e === LOCKED).length, 5, errors(rs).join(" | "));
  assert.equal((await otpRow("9876502001")).tries, 5);
  const right = await verify({ phone: "9876502001" }, "111111");
  assert.deepEqual([right.status, right.json?.error], [400, LOCKED]);
});

/* ---------- no code leaks outside demo mode ---------- */
test("OTP: with demo login off, /auth/otp never returns or logs the code it generated", async () => {
  const before = LOGS.join("").length;
  const r = await post("/auth/otp", { phone: "9876502101" });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ["channel", "expiresIn", "sent"]);
  // Recover the stored code by brute force (900,000 candidates) — only possible here because the test owns the database.
  const { code_hash } = await otpRow("9876502101");
  let code = null;
  for (let n = 100000; n < 1000000 && !code; n++) if (sha(String(n)) === code_hash) code = String(n);
  assert.ok(code, "a 6-digit code was stored");
  await sleep(300); // let the server flush anything it printed
  const logs = LOGS.join("").slice(before);
  assert.ok(!r.text.includes(code), "code in the response");
  assert.ok(!logs.includes(code), "code in the server log");
  // And it is a real, working code: the customer who received it can log in with it.
  assert.equal((await verify({ phone: "9876502101" }, code)).status, 200);
});

test("OTP: under production configuration (demo off) /auth/otp refuses without a captcha and returns no code", async () => {
  const prod = await startApi({ NODE_ENV: "production", OTP_DEMO: "false", TURNSTILE_SECRET_KEY: "0x-real-looking-secret", CORS_ORIGIN: "https://avodahloans.example" });
  const r = await post("/auth/otp", { phone: "9876502102" }, { url: prod.url }); // no captcha token: refused before any Cloudflare call
  assert.deepEqual([r.status, r.json], [400, { error: "Please complete the security check" }]);
  assert.equal(await otpRow("9876502102"), undefined, "a code was stored");
  assert.doesNotMatch(prod.logs.join(""), /\[otp\]|devOtp/);
});

/* ---------- email login ---------- */
test("OTP (email): the address is normalised, and the code works whatever its case", async () => {
  const r = await post("/auth/otp", { email: "  Priya.Sharma@Example.COM " });
  assert.equal(r.status, 200);
  assert.ok(await otpRow("priya.sharma@example.com"), "stored under the lower-cased address");
  await setCode("priya.sharma@example.com", "345678");
  const v = await verify({ email: "PRIYA.SHARMA@example.com" }, "345678");
  assert.equal(v.status, 200, v.text);
  const me = await fetch(`${API}/auth/me`, { headers: { Authorization: `Bearer ${v.json.token}` } }).then((x) => x.json());
  assert.equal(me.user.email, "priya.sharma@example.com");
});

test("OTP (email): 5 wrong guesses lock the code; the right code is then refused", async () => {
  await setCode("guess.limit@example.com", "456789");
  for (let i = 0; i < 5; i++) assert.equal((await verify({ email: "guess.limit@example.com" }, "000001")).json?.error, WRONG, `guess ${i + 1}`);
  assert.equal((await verify({ email: "guess.limit@example.com" }, "456789")).json?.error, LOCKED);
});

test("OTP (email): wrong guesses carry over to a resent code, and a code out of tries can't be replaced until it expires", async () => {
  const id = "resend.carry@example.com";
  await setCode(id, "567890");
  for (let i = 0; i < 3; i++) assert.equal((await verify({ email: id }, "000002")).json?.error, WRONG);
  assert.equal((await post("/auth/otp", { email: id })).status, 200, "resend");
  assert.equal((await otpRow(id)).tries, 3, "tries reset by the resend");
  await setCode(id, "678901"); // the new code's value (tries kept)
  for (let i = 0; i < 2; i++) assert.equal((await verify({ email: id }, "000003")).json?.error, WRONG);
  assert.equal((await verify({ email: id }, "678901")).json?.error, LOCKED, "a 6th guess was allowed");
  const again = await post("/auth/otp", { email: id });
  assert.equal(again.status, 429);
  assert.match(again.json?.error, /Too many incorrect codes/);
});

test("OTP (email): an expired code is refused", async () => {
  await setCode("expired.code@example.com", "789012", { expired: true });
  assert.deepEqual([(await verify({ email: "expired.code@example.com" }, "789012")).json?.error], [LOCKED]);
});

test("OTP (email): 3 codes per 10 minutes per address, whatever its case and the client's IP", async () => {
  const forms = ["rate.limit@example.com", "Rate.Limit@example.com", " RATE.LIMIT@EXAMPLE.COM "];
  for (const e of forms) assert.equal((await post("/auth/otp", { email: e })).status, 200, e);
  const r = await post("/auth/otp", { email: "rate.LIMIT@example.com" });
  assert.equal(r.status, 429);
  assert.match(r.json?.error, /Too many codes sent to this number or email/);
  assert.equal((await post("/auth/otp", { email: "someone.else@example.com" })).status, 200, "another address");
});

/* ---------- TRUST_PROXY: which client IP the per-IP limits see (A4/M2) ---------- */
// With TRUST_PROXY=N, Express trusts N hops and takes the client IP from X-Forwarded-For, counted from the right. Behind
// one real proxy (Render), the proxy appends the address it saw as the LAST entry; anything before it came from the
// client. These tests send exactly that shape: "<made-up by the client>, <appended by the proxy>". Note: a bare made-up
// header with TRUST_PROXY=1 and no proxy in front WOULD be trusted — which is why TRUST_PROXY must match the real proxy count.
const IP_LIMIT = /^Too many codes requested/; // otpIpLimiter (5 per 10 minutes per IP), checked before the captcha
let phoneN = 0;
const sendOtpVia = (url, xff) =>
  fetch(`${url}/auth/otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(xff && { "X-Forwarded-For": xff }) },
    body: JSON.stringify({ phone: `98765031${String(++phoneN).padStart(2, "0")}` }), // a new number each time: only the IP limit can refuse
  }).then(async (r) => ({ status: r.status, error: (await r.json().catch(() => ({}))).error }));

test("TRUST_PROXY=1: a client changing its own X-Forwarded-For can't escape the per-IP limit set on the proxy's address", async () => {
  const rs = [];
  for (let i = 1; i <= 7; i++) rs.push(await sendOtpVia(API, `198.18.${i}.${i}, 203.0.113.7`)); // made-up part changes; proxy-appended part doesn't
  assert.deepEqual(rs.slice(0, 5).map((r) => r.status), [200, 200, 200, 200, 200]);
  for (const r of rs.slice(5)) { assert.equal(r.status, 429); assert.match(r.error, IP_LIMIT); }
});

test("TRUST_PROXY=1: the limit follows the proxy-appended address (another real client has its own allowance)", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await sendOtpVia(API, `203.0.113.8`)).status, 200);
  assert.match((await sendOtpVia(API, `198.18.99.1, 203.0.113.8`)).error, IP_LIMIT, "same real client, made-up prefix");
  assert.equal((await sendOtpVia(API, `203.0.113.9`)).status, 200, "a different real client was limited");
});

test("TRUST_PROXY=0: X-Forwarded-For is ignored entirely; the limit uses the connection's own address", async () => {
  const direct = await startApi({ NODE_ENV: "development", OTP_DEMO: "false", TURNSTILE_SECRET_KEY: "", TRUST_PROXY: "0" });
  const rs = [];
  for (let i = 1; i <= 6; i++) rs.push(await sendOtpVia(direct.url, `203.0.113.${100 + i}`)); // a different "client" each time
  assert.deepEqual(rs.slice(0, 5).map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(rs[5].status, 429);
  assert.match(rs[5].error, IP_LIMIT);
  // Same connection address with no header at all: the same (used-up) allowance, so the header never chose the key.
  assert.match((await sendOtpVia(direct.url)).error, IP_LIMIT);
});

/* ---------- demo login: everyone with a local database, only OTP_DEMO_CONTACTS otherwise (A1, option 2) ---------- */
const ALLOWED_PHONE = "9876504001";
const ALLOWED_EMAIL = "demo.tester@example.com";
const demoEnv = { NODE_ENV: "development", OTP_DEMO: "true", TURNSTILE_SECRET_KEY: "" };
let restricted; // { url, logs }: OTP_DEMO=true against a database the server must treat as not local
/** A second throwaway PGlite reached at 127.0.0.2 — still this computer's loopback, but not one of the hosts the local
 * database check accepts (localhost, 127.0.0.1, ::1), so the server runs demo login in its restricted mode. */
async function restrictedApi() {
  if (restricted) return restricted;
  const d = await PGlite.create();
  await migrate(drizzle(d), { migrationsFolder: `${BACKEND}drizzle` });
  const port = await freePort();
  const s = new PGLiteSocketServer({ db: d, port, host: "127.0.0.2", maxConnections: 10 });
  await s.start();
  extraDbs.push([d, s]);
  const url = `postgresql://postgres:postgres@127.0.0.2:${port}/postgres`;
  if (!new URL(url).hostname.startsWith("127.")) throw new Error("Refusing a non-loopback test database");
  restricted = await startApi({ ...demoEnv, DATABASE_URL: url, OTP_DEMO_CONTACTS: ` ${ALLOWED_PHONE} , Demo.Tester@Example.COM` });
  return restricted;
}
const demoAt = (url) => ({
  otp: (contact) => post("/auth/otp", contact, { url }),
  verify: (contact, otp) => post("/auth/verify", { ...contact, otp }, { url }),
});

test("demo (local database): unchanged — any contact gets the code on screen and any 6 digits log in", async () => {
  const local = await startApi(demoEnv); // the main throwaway database, at 127.0.0.1
  const api = demoAt(local.url);
  const r = await api.otp({ phone: "9876504101" });
  assert.match(r.json?.devOtp ?? "", /^\d{6}$/);
  assert.equal((await api.verify({ phone: "9876504101" }, "000000")).status, 200);
  assert.doesNotMatch(local.logs.join(""), /limited to the/);
});

test("demo (restricted): the server starts limited to the allowlist, without printing it", async () => {
  const { logs } = await restrictedApi();
  const out = logs.join("");
  assert.match(out, /Demo login is limited to the 2 contact\(s\) in OTP_DEMO_CONTACTS/);
  assert.doesNotMatch(out, /9876504001|demo\.tester/i);
});

test("demo (restricted): an allowlisted phone gets the code on screen and any 6 digits log in", async () => {
  const api = demoAt((await restrictedApi()).url);
  const r = await api.otp({ phone: ` ${ALLOWED_PHONE} ` });
  assert.equal(r.status, 200);
  assert.match(r.json?.devOtp ?? "", /^\d{6}$/);
  const v = await api.verify({ phone: ALLOWED_PHONE }, "000000");
  assert.equal(v.status, 200, v.text);
  assert.ok(v.json.token);
});

test("demo (restricted): an allowlisted email works whatever its case and spaces", async () => {
  const { url } = await restrictedApi();
  const api = demoAt(url);
  const r = await api.otp({ email: "  DEMO.tester@Example.COM " });
  assert.match(r.json?.devOtp ?? "", /^\d{6}$/);
  const v = await api.verify({ email: "Demo.Tester@example.com" }, "123456");
  assert.equal(v.status, 200, v.text);
  const me = await fetch(`${url}/auth/me`, { headers: { Authorization: `Bearer ${v.json.token}` } }).then((x) => x.json());
  assert.equal(me.user.email, ALLOWED_EMAIL);
});

test("demo (restricted): anyone else gets no code and can't log in with arbitrary digits", async () => {
  const api = demoAt((await restrictedApi()).url);
  for (const contact of [{ phone: "9876504002" }, { phone: "9876504010" }, { email: "customer@example.com" }]) {
    const r = await api.otp(contact);
    assert.equal(r.status, 200, JSON.stringify(contact));
    assert.deepEqual(Object.keys(r.json).sort(), ["channel", "expiresIn", "sent"], JSON.stringify(contact));
    for (const guess of ["000000", "123456"]) {
      const v = await api.verify(contact, guess);
      assert.equal(v.status, 400, `${JSON.stringify(contact)} ${guess}`);
      assert.equal(v.json?.token, undefined);
    }
  }
});

test("demo (restricted): look-alike contacts are not allowlisted (no partial, substring or case tricks beyond normalising)", async () => {
  const api = demoAt((await restrictedApi()).url);
  for (const email of ["demo.tester@example.co", "xdemo.tester@example.com", "demo.tester@example.com.evil.in", "demo.tester+1@example.com"]) {
    const r = await api.otp({ email });
    assert.equal(r.json?.devOtp, undefined, email);
    assert.equal((await api.verify({ email }, "000000")).status, 400, email);
  }
  for (const phone of ["98765040011", "+919876504001", "987650400"]) { // not valid numbers at all: refused before any code
    assert.equal((await api.otp({ phone })).status, 400, phone);
    assert.equal((await api.verify({ phone }, "000000")).status, 400, phone);
  }
});

test("demo (restricted): no code is ever written to the log, not even an allowlisted one", async () => {
  const { url, logs } = await restrictedApi();
  const code = (await demoAt(url).otp({ email: ALLOWED_EMAIL })).json?.devOtp;
  assert.match(code ?? "", /^\d{6}$/);
  await sleep(300);
  const out = logs.join("");
  assert.doesNotMatch(out, /\[otp\] .*→/); // the local-development code line ("[otp] <contact> → <code>")
  assert.ok(!out.includes(code), "code in the server log");
});

/* ---------- a used code can't be used again ---------- */
test("OTP: a code works once; it is then gone, and no other account can use it", async () => {
  await setCode("9876502201", "890123");
  const first = await verify({ phone: "9876502201" }, "890123");
  assert.equal(first.status, 200, first.text);
  assert.equal(await otpRow("9876502201"), undefined, "the used code is still stored");
  assert.deepEqual([(await verify({ phone: "9876502201" }, "890123")).json?.error], [LOCKED], "reused by the same account");
  await setCode("9876502202", "901234"); // another account with its own pending code
  assert.equal((await verify({ phone: "9876502202" }, "890123")).json?.error, WRONG, "accepted for another account");
  assert.equal((await verify({ phone: "9876502203" }, "890123")).json?.error, LOCKED, "accepted for an account with no code");
  assert.equal((await verify({ email: "9876502201@example.com" }, "890123")).json?.error, LOCKED);
});
