// Run: node --test src/lib/errorLog.test.js
// A3: a failed request must never put personal data in the logs. Drizzle's error message carries every query value.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { UNAVAILABLE, errorHandler, safeError } from "./http.js";

const PHONE = "9876543210";
const EMAIL = "priya.sharma@example.com";
const PAN = "ABCDE1234F";
const TOKEN_HASH = "5f2b9c0e7d4a18e3b6c1f0a9d8e7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9";
const FILE = Buffer.from("%PDF-1.7 PRIVATE-DOCUMENT-BYTES");
const SECRET_VALUES = [PHONE, EMAIL, PAN, TOKEN_HASH, "PRIVATE-DOCUMENT-BYTES", "secret-upload.pdf", "params", "$1"];

/** A Drizzle query error like a failed insert, whose driver error also quotes the row (as PostgreSQL does). */
const queryError = (code, extra = {}) => new DrizzleQueryError(
  'insert into "leads" ("name", "phone", "email", "details", "token_hash", "content") values ($1, $2, $3, $4, $5, $6)',
  ["Priya Sharma", PHONE, EMAIL, JSON.stringify({ pan: PAN }), TOKEN_HASH, FILE],
  Object.assign(new Error(`null value in column "kind" violates not-null constraint. Failing row contains (${PHONE}, ${EMAIL}, ${PAN}).`), { code, table: "leads", ...extra }),
);

let base;
let server;
const logged = [];
const realError = console.error;

before(async () => {
  console.error = (...args) => logged.push(args.map(String).join(" "));
  const app = express();
  const r = express.Router();
  r.post("/leads/callback", () => { throw queryError("23502"); });
  r.get("/me/documents/:id", () => { throw queryError("ECONNREFUSED"); });
  r.post("/me/profile", () => { throw queryError("23505", { constraint: "users_phone_key" }); });
  app.use("/api", r);
  app.use(errorHandler);
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => {
  console.error = realError;
  server?.close();
});

const call = (method, path) => fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${TOKEN_HASH}` } });
const assertClean = (text) => { for (const v of SECRET_VALUES) assert.ok(!text.includes(v), `log contains ${v}: ${text}`); };

test("a database error answers the same generic 500 and logs no query values or personal data", async () => {
  logged.length = 0;
  const res = await call("POST", "/leads/callback?name=secret-upload.pdf");
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "Something went wrong" });
  assert.equal(logged.length, 1);
  assertClean(logged[0]);
  // Enough to find the problem: route, status, error type, SQLSTATE, table and where it was thrown.
  const entry = JSON.parse(logged[0].replace("[api] request failed: ", ""));
  assert.equal(entry.status, 500);
  assert.equal(entry.method, "POST");
  assert.equal(entry.path, "/api/leads/callback"); // without the query string
  assert.equal(entry.name, "DrizzleQueryError");
  assert.equal(entry.code, "23502");
  assert.equal(entry.table, "leads");
  assert.match(entry.at[0], /errorLog\.test\.js/);
});

test("a database outage still answers 503 with its message, and the log stays clean", async () => {
  logged.length = 0;
  const res = await call("GET", "/me/documents/123e4567-e89b-12d3-a456-426614174000");
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: UNAVAILABLE });
  assert.equal(logged.length, 1);
  assertClean(logged[0]);
  assert.match(logged[0], /"path":"\/api\/me\/documents\/123e4567-e89b-12d3-a456-426614174000"/);
});

test("handled database errors (409 and other 4xx) keep their answers and log nothing", async () => {
  logged.length = 0;
  const res = await call("POST", "/me/profile");
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Already exists" });
  assert.equal(logged.length, 0);
});

test("a multi-line value can't pass itself off as a stack frame; real frames are kept", () => {
  const fake = "at 9876543210 / ABCDE1234F";
  const err = new DrizzleQueryError('insert into "leads" ("phone", "message") values ($1, $2)',
    [PHONE, `Please call me\n    ${fake}\n  at injected (C:/evil.js:1:1)`], Object.assign(new Error("boom"), { code: "23502" }));
  const out = safeError(err);
  const text = JSON.stringify(out);
  for (const v of [PHONE, PAN, fake, "injected", "evil.js", "Please call me"]) assert.ok(!text.includes(v), `log contains ${v}: ${text}`);
  assert.ok(out.at.length > 0, "real frames are kept");
  assert.match(out.at[0], /^at .*errorLog\.test\.js:\d+:\d+/); // where the error was created
  // A stack that doesn't start with the message (it can't be cut safely) gives no frames at all.
  const odd = new Error(`x\n    ${fake}`);
  odd.stack = `Error: something else\n    ${fake}\n    at real (file.js:1:1)`;
  assert.deepEqual(safeError(odd).at, []);
});

test("safeError (also used for failed session renewals) never includes the message, params or query", () => {
  const out = JSON.stringify(safeError(queryError("40001")));
  assertClean(out);
  assert.doesNotMatch(out, /insert into|Failing row|Priya/);
  assert.match(out, /"code":"40001"/);
  // A plain error from code: type and location only.
  assert.doesNotMatch(JSON.stringify(safeError(new TypeError(`bad value ${PHONE}`))), new RegExp(PHONE));
});
