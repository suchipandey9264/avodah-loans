import { MemoryStore, ipKeyGenerator, rateLimit } from "express-rate-limit";

// In-memory counters: fine for a single server. With several instances, give each limiter a shared store (e.g. Redis).

/** `uncounted(status)`: answers with this status give the attempt back (e.g. nothing was saved or sent). */
const limiter = ({ minutes, limit, message, keyGenerator, uncounted }) => {
  const store = new MemoryStore();
  const middleware = rateLimit({
    windowMs: minutes * 60 * 1000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    store,
    ...(keyGenerator && { keyGenerator }),
    handler: (_req, res, _next, options) => {
      res.set("Retry-After", String(Math.ceil(options.windowMs / 1000)));
      res.status(429).json({ error: message });
    },
  });
  if (!uncounted) return middleware;
  // Not express-rate-limit's skipFailedRequests: that also gives back requests whose client hangs up before the answer,
  // which the server still completes, so dropping every connection got round the limit (M1, P1). Here only an answer
  // the server actually sent, with an uncounted status, gives the attempt back.
  return (req, res, next) =>
    middleware(req, res, (err) => {
      const key = req.rateLimit?.key; // this limiter's key (the next limiter overwrites req.rateLimit)
      if (!err && key !== undefined) res.once("finish", () => { if (uncounted(res.statusCode)) void store.decrement(key); });
      next(err);
    });
};

/** Whole API, per IP. */
export const apiLimiter = limiter({ minutes: 15, limit: 300, message: "Too many requests — please slow down and try again shortly." });

/** Sending OTPs, per IP. */
export const otpIpLimiter = limiter({ minutes: 10, limit: 5, message: "Too many codes requested — please wait 10 minutes and try again." });

const contactKey = (req) => {
  // Same choice as identify() in routes/auth.js: a non-blank email wins, otherwise the phone number.
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const contact = email || String(req.body?.phone ?? "").replace(/\D/g, "").slice(-10);
  return contact ? `contact:${contact}` : ipKeyGenerator(req.ip);
};

// The per-number limits run after the captcha and count only codes actually sent: otherwise anyone could use up a
// victim's allowance with junk requests and lock them out of login (10 minutes, or a whole day for the daily cap).

/** Sending OTPs, per phone number or email (stops one number being spammed from many IPs). */
export const otpContactLimiter = limiter({
  minutes: 10,
  limit: 3,
  message: "Too many codes sent to this number or email — please wait 10 minutes.",
  keyGenerator: contactKey,
  uncounted: (status) => status >= 400, // no code was sent
});

/** Sending OTPs, per phone number or email per day: caps code guesses on one account from rotating IPs (SEC-02). */
export const otpDailyLimiter = limiter({
  minutes: 24 * 60,
  limit: 10,
  message: "Too many codes sent to this number or email today — please try again tomorrow.",
  keyGenerator: contactKey,
  uncounted: (status) => status >= 400, // no code was sent
});

/** Verifying OTPs, per IP. */
export const verifyLimiter = limiter({ minutes: 10, limit: 10, message: "Too many attempts — please wait 10 minutes and try again." });

/** Public lead forms (callback, credit report), per IP. A 5xx (e.g. database outage) saved nothing, so it doesn't use up
 * the visitor's allowance; captcha failures still count. */
export const leadLimiter = limiter({
  minutes: 60,
  limit: 5,
  message: "You’ve sent several requests already — please try again in an hour.",
  uncounted: (status) => status >= 500,
});
