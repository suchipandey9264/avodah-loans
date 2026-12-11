import { HttpError } from "./http.js";

// Cloudflare Turnstile. Set TURNSTILE_SECRET_KEY to turn verification on; without it the check is skipped
// (handy for local work, never for production).
const SECRET = process.env.TURNSTILE_SECRET_KEY?.trim();
const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const captchaEnabled = Boolean(SECRET);
// Cloudflare's test secrets (1x0000…, 2x0000…, 3x0000…) report no real hostname/action; server.js refuses them in production.
export const captchaTestKey = /^[1-3]x0000/.test(SECRET ?? "");
// The site's own hostnames: a token solved on another website is not accepted (SEC-08).
const HOSTNAMES = new Set(
  (process.env.CORS_ORIGIN ?? "http://localhost:5173").split(",").map((o) => URL.parse(o.trim())?.hostname).filter(Boolean),
);
/** True when CORS_ORIGIN names no real site (only localhost): every real token would fail the hostname check. */
export const captchaHostsLocalOnly = [...HOSTNAMES].every((h) => h === "localhost" || h === "127.0.0.1");

/** `action` is the form the token was minted for ("otp", "callback", "credit_report"). */
export async function verifyCaptcha(token, ip, action) {
  if (!SECRET) return;
  if (typeof token !== "string" || !token || token.length > 2048) {
    throw new HttpError(400, "Please complete the security check");
  }
  let data;
  try {
    const res = await fetch(VERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret: SECRET, response: token, ...(ip && { remoteip: ip }) }),
      signal: AbortSignal.timeout(8000),
    });
    data = await res.json();
  } catch {
    throw new HttpError(503, "Security check is unavailable right now — please try again");
  }
  if (!data?.success) throw new HttpError(400, "Security check failed — please try again");
  if (!captchaTestKey && (!HOSTNAMES.has(data.hostname) || data.action !== action)) {
    throw new HttpError(400, "Security check failed — please try again");
  }
}

/** Express middleware for one form: verifies `captchaToken` from the JSON body (minted for `action`), then removes it. */
export const requireCaptcha = (action) => async (req, _res, next) => {
  await verifyCaptcha(req.body?.captchaToken, req.ip, action);
  if (req.body) delete req.body.captchaToken;
  next();
};
