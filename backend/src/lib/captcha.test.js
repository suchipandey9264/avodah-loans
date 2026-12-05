import assert from "node:assert/strict";
import { test } from "node:test";

// captcha.js reads its configuration at import time: a real-looking (non-test) secret and the site's origins.
process.env.TURNSTILE_SECRET_KEY = "0x-real-looking-secret";
process.env.CORS_ORIGIN = "https://avodahloans.example,http://localhost:5173";
const { verifyCaptcha, captchaEnabled, captchaTestKey } = await import("./captcha.js");

/** Fakes Cloudflare's siteverify answer (no network). */
const answer = (body) => { globalThis.fetch = async () => ({ json: async () => body }); };
const rejects = (p) => assert.rejects(p, (e) => e.status === 400);

test("SEC-08: a real secret is not treated as a test key", () => {
  assert.equal(captchaEnabled, true);
  assert.equal(captchaTestKey, false);
});

test("SEC-08: a token from the site's hostname for the right form passes", async () => {
  answer({ success: true, hostname: "avodahloans.example", action: "otp" });
  await verifyCaptcha("token", "1.2.3.4", "otp");
});

test("SEC-08: a token solved on another website is refused", async () => {
  answer({ success: true, hostname: "evil.example", action: "otp" });
  await rejects(verifyCaptcha("token", "1.2.3.4", "otp"));
});

test("SEC-08: a token minted for another form is refused", async () => {
  answer({ success: true, hostname: "avodahloans.example", action: "callback" });
  await rejects(verifyCaptcha("token", "1.2.3.4", "otp"));
});

test("captcha: an unsuccessful or missing token is refused", async () => {
  answer({ success: false });
  await rejects(verifyCaptcha("token", "1.2.3.4", "otp"));
  await rejects(verifyCaptcha("", "1.2.3.4", "otp"));
});
