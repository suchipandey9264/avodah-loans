// Test harness: an in-memory PostgreSQL (PGlite) behind a real socket, the website API as a child process,
// and optionally the CRM API on the same database (they share it in production).
// backend/.env is never loaded and every server gets an explicit environment, so tests can't touch Neon.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const BACKEND = fileURLToPath(new URL("..", import.meta.url));
// The CRM repo owns the shared schema (its migrations) and the CRM API. Default: a sibling checkout.
export const CRM_DIR = process.env.CRM_DIR ?? fileURLToPath(new URL("../../../CRM/backend", import.meta.url));
export const crmAvailable = existsSync(`${CRM_DIR}/drizzle/meta/_journal.json`);
export const crmApiAvailable = crmAvailable && existsSync(`${CRM_DIR}/node_modules`);
export const NEEDS_CRM = crmAvailable ? false : `needs the CRM repo at ${CRM_DIR} (it owns the shared schema) — set CRM_DIR`;
export const NEEDS_CRM_API = crmApiAvailable ? false : `needs the CRM backend with node_modules at ${CRM_DIR}`;
// Captcha uses Cloudflare's always-pass TEST secret (needs internet). TEST_CAPTCHA=off runs offline; captcha checks are then skipped.
export const captchaOn = process.env.TEST_CAPTCHA !== "off";
export const CAPTCHA = "XXXX.DUMMY.TOKEN.XXXX";
export const CRM_ADMIN = { email: "audit.admin@example.com", password: "Audit-Pass-2026x" };

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const wait = sleep;
/** Waits for `p` at most `ms`: teardown must never hang a test file (a stuck close would block the whole run). */
export const within = (p, ms = 5000) => Promise.race([Promise.resolve(p).catch(() => {}), sleep(ms)]);
export const ok = (cond, msg) => { if (!cond) throw new Error(msg); };

/**
 * Returns check(id, area, scenario, expected, fn) → one node:test test per audit check.
 * `todo` maps check ids to the open issue they demonstrate: they run and report but don't fail the suite
 * (once the issue is fixed the check passes; then remove it from `todo`). `skip` maps check ids to a reason.
 */
export function makeCheck({ todo = {}, skip = {} } = {}) {
  return (id, area, scenario, expected, fn) =>
    test(`${id} · ${area} · ${scenario}`, { todo: todo[id] ? `open issue ${todo[id]}` : false, skip: skip[id] || false }, async (t) => {
      let out;
      try {
        out = await fn();
      } catch (e) {
        throw new Error(`${e.message}\n    expected: ${expected}`, { cause: e });
      }
      if (out) t.diagnostic(typeof out === "object" ? JSON.stringify(out) : String(out));
    });
}

// A killed process has exitCode null and signalCode "SIGTERM": waiting for its "exit" again would hang forever.
const ended = (child) => child.exitCode !== null || child.signalCode !== null;

async function waitHealthy(url, child, logs) {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not listening yet: try again */ }
    if (ended(child)) break;
    await sleep(100);
  }
  throw new Error(`Server did not start:\n${logs.join("\n")}`);
}

/**
 * Starts PGlite (+ the CRM's migrations, + the demo lenders copied read-only from src/data/loans.js),
 * the website API and, with { crm: true }, the CRM API. Returns helpers; call stop() in after().
 */
export async function startStack({ crm = false, siteOrigin = "http://localhost:5173", env: envOverrides = {} } = {}) {
  if (!crmAvailable) throw new Error(NEEDS_CRM);
  const db = await PGlite.create();
  const dbPort = await freePort();
  let pgServer;
  const startDb = async () => {
    pgServer = new PGLiteSocketServer({ db, port: dbPort, host: "127.0.0.1", maxConnections: 10 });
    await pgServer.start();
  };
  await startDb();
  const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${dbPort}/postgres`;
  if (new URL(DATABASE_URL).hostname !== "127.0.0.1") throw new Error("Refusing a non-local test database");

  // The real schema: the CRM's migrations (its 0000 is the website's 0000), so the website's own migrator finds nothing to do.
  {
    const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    await migrate(drizzle(pool), { migrationsFolder: `${CRM_DIR}/drizzle` });
    const { LENDERS } = await import(pathToFileURL(`${BACKEND}/src/data/loans.js`).href);
    for (const [i, l] of LENDERS.entries()) {
      await pool.query(
        "insert into lenders (id, name, full_name, logo, kind, tier, sort_order, products, fee, about, lowest_rate) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [l.id, l.name, l.fullName, l.logo, l.kind, l.tier, i, JSON.stringify(l.products), l.fee, l.about, l.lowestRate],
      );
    }
    await pool.end();
  }

  const apiPort = await freePort();
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT, // needed by Node on Windows
    DATABASE_URL,
    PG_POOL_MAX: "1", // PGlite is a single session
    NODE_ENV: "development",
    OTP_DEMO: "true",
    TRUST_PROXY: "0",
    CORS_ORIGIN: [siteOrigin, "http://localhost:5173"].join(","),
    TURNSTILE_SECRET_KEY: captchaOn ? "1x0000000000000000000000000000000AA" : "",
    PORT: String(apiPort),
    ...envOverrides,
  };
  const apiLogs = [];
  let api;
  const startApi = async () => {
    api = spawn(process.execPath, ["src/server.js"], { cwd: BACKEND, env });
    const onData = (d) => apiLogs.push(...String(d).split("\n").filter(Boolean));
    api.stdout.on("data", onData);
    api.stderr.on("data", onData);
    await waitHealthy(`http://127.0.0.1:${apiPort}/api/health`, api, apiLogs);
  };
  const stopApi = async () => {
    if (!api || ended(api)) return;
    api.kill();
    await once(api, "exit").catch(() => {});
  };
  await startApi();
  // If a test file crashes before its cleanup, don't leave server processes running.
  process.on("exit", () => { api?.kill(); crmProc?.kill(); });

  let crmProc, crmPort, crmEnv;
  const crmLogs = [];
  const startCrm = async () => {
    crmProc = spawn(process.execPath, ["src/server.js"], { cwd: CRM_DIR, env: crmEnv });
    const onData = (d) => crmLogs.push(...String(d).split("\n").filter(Boolean));
    crmProc.stdout.on("data", onData);
    crmProc.stderr.on("data", onData);
    await waitHealthy(`http://127.0.0.1:${crmPort}/api/health`, crmProc, crmLogs);
  };
  const stopCrm = async () => {
    if (!crmProc || ended(crmProc)) return;
    crmProc.kill();
    await once(crmProc, "exit").catch(() => {});
  };
  if (crm) {
    if (!crmApiAvailable) throw new Error(NEEDS_CRM_API);
    crmPort = await freePort();
    crmEnv = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL, PG_POOL_MAX: "1", NODE_ENV: "test", TRUST_PROXY: "0", PORT: String(crmPort), CRM_URL: "http://crm.test", CORS_ORIGIN: "http://localhost:5174", CRM_ADMIN_PASSWORD: CRM_ADMIN.password };
    await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ["src/scripts/crm-admin.js", CRM_ADMIN.email, "Audit Admin"], { cwd: CRM_DIR, env: crmEnv });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (out += d));
      c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`crm-admin failed:\n${out}`))));
    });
    await startCrm();
  }

  return {
    db,
    DATABASE_URL,
    apiUrl: `http://127.0.0.1:${apiPort}/api`,
    apiPort,
    crmUrl: crm ? `http://127.0.0.1:${crmPort}/api/crm` : null,
    apiLogs,
    crmLogs,
    /** Runs one SQL statement on the throwaway database. */
    sql: async (q) => (await db.query(q)).rows,
    /** Restarts the website API (resets its in-memory rate limits). */
    restartApi: async () => { await stopApi(); await startApi(); },
    setOtpDemo: async (on) => { env.OTP_DEMO = on ? "true" : "false"; await stopApi(); await startApi(); },
    stopApi,
    startApi,
    stopCrm,
    startCrm,
    stopDb: () => pgServer.stop(),
    startDb,
    async stop() {
      await within(stopCrm());
      await within(stopApi());
      await within(pgServer.stop());
      await within(db.close());
    },
  };
}
