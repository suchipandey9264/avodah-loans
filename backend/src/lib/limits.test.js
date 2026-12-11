// Run: node --test src/lib/limits.test.js
// The daily OTP cap per contact (SEC-02). Through /auth/otp it can't be reached in a test run — the 3-per-10-minutes
// per-contact limit stops a 4th code first — so the limiter itself is checked here, exactly as auth.js mounts it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { otpDailyLimiter } from "./limits.js";

let base;
let server;
before(async () => {
  const app = express();
  app.set("trust proxy", 1);
  // Stands in for POST /auth/otp after the captcha: 200 = a code was "sent"; ?fail=1 = refused (no code sent).
  app.post("/otp", express.json(), otpDailyLimiter, (req, res) =>
    req.query.fail ? res.status(400).json({ error: "Enter a valid 10-digit mobile number" }) : res.json({ sent: true, channel: "phone", expiresIn: 300 }));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

let ipN = 0;
const send = (contact, { fail = false } = {}) =>
  fetch(`${base}/otp${fail ? "?fail=1" : ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}` }, // a new IP each time
    body: JSON.stringify(contact),
  }).then(async (r) => ({ status: r.status, text: await r.text() }));

test("daily OTP cap: 10 codes per contact in 24 hours from any IPs, the 11th is refused and reveals no code", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await send({ phone: "9876501001" })).status, 200, `code ${i + 1}`);
  const r = await send({ phone: "9876501001" });
  assert.equal(r.status, 429);
  assert.deepEqual(JSON.parse(r.text), { error: "Too many codes sent to this number or email today — please try again tomorrow." });
  assert.doesNotMatch(r.text, /\d{6}|devOtp/); // the exact body is checked above: only the refusal message
});

test("daily OTP cap: the same number written differently shares the cap; other contacts have their own", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await send({ phone: i % 2 ? " 9876501002 " : "9876501002" })).status, 200);
  assert.equal((await send({ phone: "+91 98765 01002" })).status, 429, "same number, other format");
  assert.equal((await send({ phone: "9876501003" })).status, 200, "another number");
  for (let i = 0; i < 10; i++) assert.equal((await send({ email: i % 2 ? "Daily.Cap@Example.com" : "daily.cap@example.com" })).status, 200);
  assert.equal((await send({ email: " DAILY.CAP@EXAMPLE.COM " })).status, 429, "same email, other case");
  assert.equal((await send({ email: "other@example.com" })).status, 200, "another email");
});

test("daily OTP cap: refused requests (no code sent) don't use it up", async () => {
  for (let i = 0; i < 15; i++) assert.equal((await send({ phone: "9876501004" }, { fail: true })).status, 400);
  for (let i = 0; i < 10; i++) assert.equal((await send({ phone: "9876501004" })).status, 200, `code ${i + 1}`);
  assert.equal((await send({ phone: "9876501004" })).status, 429);
});
