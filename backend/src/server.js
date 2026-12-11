import cors from "cors";
import express from "express";
import { connectDB, pool } from "./lib/db.js";
import { HttpError, allowedMethods, errorHandler, session } from "./lib/http.js";
import { captchaEnabled, captchaHostsLocalOnly, captchaTestKey } from "./lib/captcha.js";
import { apiLimiter } from "./lib/limits.js";
import { demoConfigProblem, demoContactCount, demoRestricted } from "./lib/demo.js";
import activity from "./routes/activity.js";
import auth from "./routes/auth.js";
import documents from "./routes/documents.js";
import loans from "./routes/loans.js";

const app = express();
// Behind a proxy (Render, Nginx…) set TRUST_PROXY=1 so rate limits see the visitor's IP, not the proxy's.
// Whole numbers only (A4): "true", "yes", "1.5" or "" used to become NaN, which silently trusted no proxy at all.
const TRUST_PROXY = process.env.TRUST_PROXY ?? "0";
if (!/^\d+$/.test(TRUST_PROXY)) {
  console.error("Refusing to start: TRUST_PROXY must be a whole number of proxies in front of this server (0, 1, 2…), or unset for 0.");
  process.exit(1);
}
app.set("trust proxy", Number(TRUST_PROXY));
const PORT = Number(process.env.PORT ?? 4000);
const origins = (process.env.CORS_ORIGIN ?? "http://localhost:5173").split(",").map((s) => s.trim());

app.disable("x-powered-by");
// API-only responses (JSON and document downloads): nothing to frame, embed or load from them (S6).
app.use((_req, res, next) => {
  res.set({
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  next();
});
app.use(cors({ origin: origins }));
app.use(express.json({ limit: "100kb" }));
app.use("/api", apiLimiter);
app.use(session);

// This server is only the API; send anyone who opens it in a browser to the website.
app.get("/", (_req, res) => res.redirect(origins[0]));

app.get("/api/health", async (_req, res) => {
  const db = await pool.query("select 1").then(() => true, () => false);
  res.status(db ? 200 : 503).json({ ok: db, db }); // 503 so uptime monitors notice a database outage
});
app.use("/api", loans);
app.use("/api/auth", auth);
app.use("/api", activity);
app.use("/api", documents);

// No route answered. A known API path with another method → 405 + Allow (FSA-15); anything else → 404.
// OPTIONS never gets here: cors() answers every preflight with 204.
app.use("/api", (req, res, next) => {
  let allow = [];
  try {
    allow = allowedMethods(req.app.router, req.originalUrl.split("?")[0]); // the raw path, as the router matched it
  } catch (err) {
    console.error("[405] route inspection failed:", err.message); // fail safe: plain 404, nothing internal in the response
  }
  if (!allow.length || allow.includes(req.method)) return next(new HttpError(404, "Not found"));
  res.set("Allow", allow.join(", "));
  next(new HttpError(405, "Method not allowed"));
});

app.use(errorHandler); // logs 5xx without any request or query values (A3)

// Fail closed (S1): demo login lets anyone into any account, so it only runs under NODE_ENV=development (`npm run dev`).
if (process.env.OTP_DEMO === "true" && process.env.NODE_ENV !== "development") {
  console.error("Refusing to start: OTP_DEMO=true is only allowed with NODE_ENV=development (npm run dev). Set OTP_DEMO=false.");
  process.exit(1);
}
// …and with a database that isn't on this computer, only for the internal test contacts in OTP_DEMO_CONTACTS (A1):
// open demo login there would open every real customer's account. Neither the database URL nor the contacts are printed.
const demoProblem = demoConfigProblem();
if (demoProblem) {
  console.error(`Refusing to start: OTP_DEMO=true with a database that isn't local is only allowed for the internal test contacts in OTP_DEMO_CONTACTS — ${demoProblem}. Set OTP_DEMO=false, or list those contacts.`);
  process.exit(1);
}
if (demoRestricted) console.warn(`[otp] Demo login is limited to the ${demoContactCount} contact(s) in OTP_DEMO_CONTACTS (the database is not local).`);
// Outside development a real captcha is required, failing closed like demo login (S4): no key means no captcha, and
// Cloudflare's test keys pass everyone. Tokens are checked against CORS_ORIGIN's hostnames, so it must name the site.
if (process.env.NODE_ENV !== "development") {
  if (!captchaEnabled || captchaTestKey) {
    console.error("Refusing to start: outside development you need your real TURNSTILE_SECRET_KEY (it is missing or a Cloudflare test key).");
    process.exit(1);
  }
  if (captchaHostsLocalOnly) {
    console.error("Refusing to start: set CORS_ORIGIN to your site's origins (e.g. https://avodahloans.com,https://www.avodahloans.com) — captcha tokens are checked against them.");
    process.exit(1);
  }
}

try {
  await connectDB();
  app.listen(PORT, (err) => {
    if (err) {
      console.error(`Could not start — port ${PORT}: ${err.message}`);
      process.exit(1);
    }
    console.log(`AvodahLoans API on http://localhost:${PORT}`);
    if (!captchaEnabled) console.warn("[captcha] TURNSTILE_SECRET_KEY is not set — captcha checks are OFF");
  });
} catch (err) {
  console.error("Could not start — PostgreSQL error:", err.cause?.message ?? err.message);
  process.exit(1);
}
