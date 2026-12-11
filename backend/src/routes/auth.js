import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { otps, sessions, users } from "../db/schema.js";
import { requireCaptcha } from "../lib/captcha.js";
import { db } from "../lib/db.js";
import { demoFor, demoLogsCodes } from "../lib/demo.js";
import { HttpError, SESSION_IDLE_MS, publicUser, requireUser, sha256 } from "../lib/http.js";
import { otpContactLimiter, otpDailyLimiter, otpIpLimiter, verifyLimiter } from "../lib/limits.js";
import { email, parse, phone, verifyBody } from "../lib/validate.js";

const r = Router();
// Demo mode (any 6 digits log in) needs OTP_DEMO=true AND NODE_ENV=development; with a database that isn't local it
// applies only to the contacts in OTP_DEMO_CONTACTS (lib/demo.js). server.js refuses to start in any other case (S1, A1).
const OTP_TTL = 5 * 60 * 1000;
// Wrong guesses per live code window (carried over on resend); with the send caps (3 per 10 min, 10 per day, after the
// captcha) that is at most ~50 guesses a day per number. No longer lock: it would mostly let attackers lock users out.
const MAX_TRIES = 5;
const sameHash = (a, b) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/** Accepts { phone } or { email }; returns { field, value } or throws a 400. */
function identify(body) {
  if (body?.email != null && String(body.email).trim()) {
    return { field: "email", value: parse(z.object({ email }), { email: String(body.email) }).email };
  }
  return { field: "phone", value: parse(z.object({ phone }), { phone: String(body?.phone ?? "") }).phone };
}

/** POST /api/auth/otp { phone } | { email }, captchaToken — sends a 6-digit OTP by SMS or email. */
// Per-IP limit first (caps junk traffic); per-number limits only after the captcha, counting codes actually sent.
r.post("/otp", otpIpLimiter, requireCaptcha("otp"), otpContactLimiter, otpDailyLimiter, async (req, res) => {
  const { field, value } = identify(req.body);
  const code = String(randomInt(100000, 1000000));
  const now = new Date();
  const codeHash = sha256(code);
  const expiresAt = new Date(now.getTime() + OTP_TTL);
  // One atomic statement (no read-then-write race with /verify): wrong guesses carry over to the new code while the
  // previous one is live, so resending can't reset them (SEC-02); a code out of tries is only replaced once it expires.
  const [issued] = await db
    .insert(otps)
    .values({ identifier: value, codeHash, tries: 0, expiresAt })
    .onConflictDoUpdate({
      target: otps.identifier,
      set: { codeHash, expiresAt, tries: sql`case when ${otps.expiresAt} > ${now} then ${otps.tries} else 0 end` },
      setWhere: sql`${otps.tries} < ${MAX_TRIES} or ${otps.expiresAt} <= ${now}`,
    })
    .returning({ identifier: otps.identifier });
  if (!issued) {
    const [locked] = await db.select({ expiresAt: otps.expiresAt }).from(otps).where(eq(otps.identifier, value)).limit(1);
    const minutes = Math.max(1, Math.ceil(((locked?.expiresAt ?? now) - now) / 60000));
    throw new HttpError(429, `Too many incorrect codes — try again in ${minutes} minute${minutes > 1 ? "s" : ""}`);
  }
  // TODO: send `code` by SMS (MSG91, Twilio…) when field === "phone", or by email (Resend, SES, Nodemailer…) when "email".
  const demo = demoFor(value); // everyone else: the code is never logged or returned
  if (demo && demoLogsCodes) console.log(`[otp] ${value} → ${code}`);
  res.json({ sent: true, channel: field, expiresIn: OTP_TTL / 1000, ...(demo && { devOtp: code }) });
});

/** POST /api/auth/verify { phone | email, otp, name? } → { token, user } */
r.post("/verify", verifyLimiter, async (req, res) => {
  const { field, value } = identify(req.body);
  const { otp, name } = parse(verifyBody, req.body);

  // Demo mode mirrors the old front-end behaviour: any 6 digits work — only for the contacts demo mode covers.
  if (!demoFor(value)) {
    const [entry] = await db
      .update(otps)
      .set({ tries: sql`${otps.tries} + 1` })
      .where(and(eq(otps.identifier, value), lt(otps.tries, MAX_TRIES), gt(otps.expiresAt, new Date())))
      .returning({ codeHash: otps.codeHash });
    if (!entry) throw new HttpError(400, "Code expired or too many attempts — request a new one");
    if (!sameHash(entry.codeHash, sha256(otp))) throw new HttpError(400, "Incorrect code");
  }

  // Staff (CRM) accounts and suspended/pending accounts can't sign in as website customers (S8). role_id and status
  // are CRM-owned columns: read through to_jsonb so a database without them still works.
  const [existing] = await db.select({ row: sql`to_jsonb(${users})` }).from(users).where(eq(users[field], value)).limit(1);
  if (existing && (existing.row.role_id || (existing.row.status ?? "active") !== "active")) {
    throw new HttpError(403, "This account can't sign in to the website. Please contact support.");
  }
  await db.delete(otps).where(eq(otps.identifier, value));

  // Find-or-create the user by phone/email. The typed name is used only when the account has none: CRM staff own the
  // name after that, and a login must not undo their corrections (B-4, INT-02).
  const [user] = await db
    .insert(users)
    .values({ [field]: value, ...(name && { name }) })
    .onConflictDoUpdate({ target: users[field], set: name ? { name: sql`coalesce(nullif(${users.name}, ''), ${name})` } : { [field]: value } })
    .returning();

  const token = randomBytes(32).toString("hex");
  await db.insert(sessions).values({ tokenHash: sha256(token), userId: user.id, expiresAt: new Date(Date.now() + SESSION_IDLE_MS) });
  res.json({ token, user: publicUser(user) });
});

r.get("/me", requireUser, (req, res) => res.json({ user: publicUser(req.user) }));

/** POST /api/auth/logout — ends this device's session only. */
r.post("/logout", async (req, res) => {
  if (req.tokenHash) await db.delete(sessions).where(eq(sessions.tokenHash, req.tokenHash));
  res.json({ ok: true });
});

/** POST /api/auth/logout-all — ends every website session of this customer (SEC-04). Never CRM staff sessions. */
r.post("/logout-all", requireUser, async (req, res) => {
  await db.delete(sessions).where(and(
    eq(sessions.userId, req.user.id),
    sql`coalesce(to_jsonb(${sessions}) ->> 'kind', 'customer') = 'customer'`, // CRM-owned column: read via to_jsonb
  ));
  res.json({ ok: true });
});

export default r;
