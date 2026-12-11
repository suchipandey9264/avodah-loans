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
after(async () => {
  for (const c of servers) c.kill();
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
