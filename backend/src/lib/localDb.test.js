import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { localDatabaseProblem } from "./localDb.js";

const BACKEND = fileURLToPath(new URL("../..", import.meta.url));
const DRIZZLE_KIT = `${BACKEND}node_modules/drizzle-kit/bin.cjs`; // the CLI `npx drizzle-kit` runs
// Never a real database: .invalid can't resolve, and port 1 on this computer has no PostgreSQL behind it.
const REMOTE = "postgresql://user:secret@db.example.invalid:5432/shared?sslmode=require";
const LOCAL_CLOSED = "postgresql://user:secret@127.0.0.1:1/local";

/** Runs a command with exactly this env (backend/.env never overrides a variable given here). */
const run = (args, env) => spawnSync(process.execPath, args, {
  cwd: BACKEND, encoding: "utf8", timeout: 60_000,
  env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env },
});
const refused = (r) => {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /Refusing to run/);
  assert.doesNotMatch(r.stdout + r.stderr, /PostgreSQL connected|secret|example\.invalid/); // no connection, no URL leak
};

test("local databases are accepted outside production", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(localDatabaseProblem(`postgresql://u:p@${host}:5432/db`, "development"), null, host);
    assert.equal(localDatabaseProblem(`postgres://u:p@${host}/db`, undefined), null, host);
  }
  assert.equal(localDatabaseProblem("postgresql://u:p@[0:0:0:0:0:0:0:1]/db", "development"), null); // normalised to [::1]
  assert.equal(localDatabaseProblem("postgresql://u:p@localhost/db?sslmode=disable&application_name=x", "test"), null);
});

test("a local URL whose host or hostaddr query parameter points elsewhere is refused", () => {
  for (const url of [
    "postgresql://u:p@localhost/db?host=db.example.invalid",
    "postgresql://u:p@127.0.0.1:5432/db?sslmode=disable&host=ep-quiet-sky-123456.aws.neon.tech",
    "postgresql://u:p@localhost:5432/db?hostaddr=203.0.113.9",
    "postgresql://u:p@[::1]/db?hostaddr=",
    "postgresql://u:p@localhost/db?host=localhost", // refused too: no host in query parameters at all
  ]) assert.match(localDatabaseProblem(url, "development"), /host in a query parameter/, url);
});

test("remote, Neon and Render database hosts are refused", () => {
  for (const url of [
    REMOTE,
    "postgresql://u:p@ep-quiet-sky-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
    "postgresql://u:p@dpg-abc123-a.oregon-postgres.render.com/db",
    "postgresql://u:p@dpg-abc123-a/db",
    "postgresql://u:p@localhost.example.com/db",
    "postgresql://u:p@10.0.0.5/db",
  ]) assert.match(localDatabaseProblem(url, "development"), /not point at a database on this computer/, url);
});

test("a missing, malformed or non-PostgreSQL DATABASE_URL is refused", () => {
  for (const url of [undefined, "", "not a url", "host=localhost dbname=x", "http://localhost/db", "postgresql:///db?host=/tmp"]) {
    assert.ok(localDatabaseProblem(url, "development"), String(url));
  }
});

test("NODE_ENV=production is refused even for a local database", () => {
  for (const env of ["production", "Production", "PRODUCTION", "prod", " production ", "Prod\n"]) {
    assert.equal(localDatabaseProblem("postgresql://u:p@localhost/db", env), "NODE_ENV is production", JSON.stringify(env));
  }
  for (const env of [undefined, "", "development", "Development", "test", "dev"]) {
    assert.equal(localDatabaseProblem("postgresql://u:p@localhost/db", env), null, JSON.stringify(env));
  }
  assert.match(localDatabaseProblem("postgresql://u:p@db.example.invalid/db", "development"), /not point at/); // hosts still checked
});

test("db:migrate and seed stop before connecting to a remote database", () => {
  for (const script of ["src/scripts/migrate.js", "src/scripts/seed.js"]) refused(run([script], { DATABASE_URL: REMOTE }));
});

test("db:migrate, seed and drizzle-kit push stop before connecting when ?host= redirects a localhost URL", () => {
  const DATABASE_URL = "postgresql://user:secret@localhost:1/db?host=db.example.invalid";
  for (const args of [["src/scripts/migrate.js"], ["src/scripts/seed.js"], [DRIZZLE_KIT, "push"]]) refused(run(args, { DATABASE_URL }));
});

test("db:migrate and seed stop under NODE_ENV=production, even for a local URL", () => {
  for (const script of ["src/scripts/migrate.js", "src/scripts/seed.js"]) {
    refused(run([script], { DATABASE_URL: LOCAL_CLOSED, NODE_ENV: "production" }));
  }
});

test("drizzle-kit push, migrate, pull and studio refuse a remote database", () => {
  for (const command of ["push", "migrate", "pull", "studio"]) {
    const r = run([DRIZZLE_KIT, command], { DATABASE_URL: REMOTE });
    refused(r);
    assert.match(r.stderr, new RegExp(`drizzle-kit ${command}`));
  }
});

test("drizzle-kit commands that never connect (generate, check) still load the config with a remote URL", () => {
  // Load the config as drizzle-kit would for `generate` (running it could write a migration file).
  const generate = run(["--input-type=module", "-e",
    "process.argv.splice(1, Infinity, 'drizzle-kit', 'generate'); const { default: c } = await import('./drizzle.config.js'); console.log(c.out);"],
  { DATABASE_URL: REMOTE });
  assert.equal(generate.status, 0, generate.stderr);
  assert.equal(generate.stdout.trim(), "./drizzle");
  // `check` only reads ./drizzle: the real CLI runs and is not refused.
  const check = run([DRIZZLE_KIT, "check"], { DATABASE_URL: REMOTE });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.doesNotMatch(check.stderr, /Refusing to run/);
});
