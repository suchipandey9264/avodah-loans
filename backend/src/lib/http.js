import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { sessions, users } from "../db/schema.js";
import { db } from "./db.js";

export class HttpError extends Error {
  /** `extra.fields` maps field names to messages (set by validate.parse). */
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.fields = extra.fields;
  }
}

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/**
 * HTTP methods the registered routes accept for a raw URL path, sorted (e.g. ["GET", "HEAD"]); [] when no route has it (FSA-15).
 * Relies on Express 5's router internals (router 2.x: `router.stack`, `layer.match`, `layer.route._methods()`, a mounted
 * router's `layer.handle.stack`) — the same ones Express uses for its own OPTIONS reply. http.test.js fails if an upgrade
 * changes them, and the caller treats any error as "no route" (404).
 */
export function allowedMethods(router, path) {
  const found = new Set();
  for (const layer of router.stack) {
    if (!layer.match(path)) continue;
    if (layer.route) for (const m of layer.route._methods()) found.add(m);
    // A mounted router: check the rest of the path against its own routes.
    else if (Array.isArray(layer.handle?.stack)) for (const m of allowedMethods(layer.handle, path.slice(layer.path.length) || "/")) found.add(m);
  }
  return [...found].sort();
}

export const UNAVAILABLE = "Our service is temporarily unavailable — please try again in a moment.";
// Connection-level failures (database down, restarting or unreachable), as opposed to a bad query.
const DB_DOWN_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006"]);
/** True when `err` means the database can't be reached: answer 503 (nothing was saved), not 500 (FSA-04). */
export function isDbUnavailable(err) {
  for (let e = err; e; e = e.cause) {
    if (DB_DOWN_CODES.has(e.code) || /Connection terminated|timeout exceeded when trying to connect/i.test(e.message ?? "")) return true;
  }
  return false;
}

/**
 * What may be logged about a failed request: its method and path, status and error codes — never an error message. Drizzle puts
 * every query value in its message (phone, email, PAN, OTP/session hashes, uploaded file bytes), and PostgreSQL messages
 * can quote values too. Stack frames are kept (file and line numbers) only after removing the message from the stack.
 */
export function safeError(err, req) {
  const db = err?.cause ?? {}; // the driver's error (SQLSTATE, table, constraint), when there is one
  // The stack starts with String(err), i.e. the message, which can span lines (a value with "\n    at …" would look like
  // a frame). Cut exactly that prefix; if the stack doesn't start with it, log no frames at all.
  const stack = String(err?.stack ?? "");
  const head = err ? String(err) : "";
  const frames = head && stack.startsWith(head) ? stack.slice(head.length) : "";
  return {
    ...(req && { method: req.method, path: req.originalUrl.split("?")[0] }), // never the query string
    name: err?.constructor?.name ?? err?.name, // e.g. DrizzleQueryError, TypeError
    code: db.code ?? err?.code,
    ...(db.table && { table: db.table }),
    ...(db.constraint && { constraint: db.constraint }),
    at: frames.split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 5).map((l) => l.trim()),
  };
}

// Customer sessions (B-10, SEC-04): a session lapses after 7 days without use and 30 days after login, however often it
// is used. Each use moves the expiry to min(now + 7 days, created + 30 days) — at most one write an hour; sessions from
// before this policy (30-day expiry) move to the 7-day rule on their first use.
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_STEP_MS = 60 * 60 * 1000;

/** Reads the Bearer token and attaches req.user (or null); renews the session's expiry as above. */
export async function session(req, _res, next) {
  req.user = null;
  req.tokenHash = null;
  req.authUnavailable = false;
  const token = req.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return next();
  const tokenHash = sha256(token);
  const now = Date.now();
  let row;
  try {
    [row] = await db
      .select({ user: users, expiresAt: sessions.expiresAt, createdAt: sessions.createdAt })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          gt(sessions.expiresAt, new Date(now)),
          gt(sessions.createdAt, new Date(now - SESSION_MAX_MS)), // never valid beyond 30 days from login
          // Customer sessions of active customer accounts only: a CRM staff token, a staff account or a suspended/pending
          // account never opens the website API (S8, INT-04). These columns are CRM-owned: read via to_jsonb (null-safe).
          sql`coalesce(to_jsonb(${sessions}) ->> 'kind', 'customer') = 'customer'`,
          sql`to_jsonb(${users}) ->> 'role_id' is null`,
          sql`coalesce(to_jsonb(${users}) ->> 'status', 'active') = 'active'`,
        ),
      )
      .limit(1);
  } catch (err) {
    if (!isDbUnavailable(err)) throw err;
    // Database down: public endpoints carry on as logged out; requireUser answers 503 (FSA-13).
    req.authUnavailable = true;
    return next();
  }
  if (row) {
    req.tokenHash = tokenHash;
    req.user = row.user;
    const target = Math.min(now + SESSION_IDLE_MS, new Date(row.createdAt).getTime() + SESSION_MAX_MS);
    if (Math.abs(target - new Date(row.expiresAt).getTime()) > RENEW_STEP_MS) {
      try {
        await db.update(sessions).set({ expiresAt: new Date(target) }).where(eq(sessions.tokenHash, tokenHash));
      } catch (err) {
        // A failed renewal must not fail the request: the session is still valid until its current expiry.
        if (!isDbUnavailable(err)) console.error("[session] renewal failed:", JSON.stringify(safeError(err))); // its params hold the token hash
      }
    }
  }
  next();
}

/** The API's last error handler: maps database and parser errors to statuses; a 5xx answers a generic message. */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  let status = err.status ?? 500;
  let message = err.message;
  // PostgreSQL errors (Drizzle wraps them; the driver's error is in err.cause)
  const pgCode = err.cause?.code ?? err.code;
  if (pgCode === "23505") { status = 409; message = "Already exists"; } // unique violation
  if (pgCode === "23503" || pgCode === "23514" || pgCode === "22P02") { status = 400; message = "Invalid request"; } // foreign key, check, bad uuid
  if (err.type === "entity.parse.failed") { status = 400; message = "Invalid JSON"; }
  if (err.type === "entity.too.large") { status = 413; message = req.path.includes("/documents") ? "Files must be 5 MB or smaller" : "Request is too large"; }
  if (isDbUnavailable(err)) { status = 503; message = UNAVAILABLE; } // the database can't be reached: nothing was saved
  if (status >= 500) console.error("[api] request failed:", JSON.stringify({ status, ...safeError(err, req) }));
  res.status(status).json({ error: status >= 500 && status !== 503 ? "Something went wrong" : message, ...(err.fields && { fields: err.fields }) });
}

export function requireUser(req, _res, next) {
  // 503, not 401, when the login couldn't be checked: the website logs people out on a 401.
  if (!req.user) return next(req.authUnavailable ? new HttpError(503, UNAVAILABLE) : new HttpError(401, "Please log in"));
  next();
}

/** Shape returned to the browser. `id` is the phone or email the user signed in with. */
export const publicUser = (u) => ({
  id: u.phone || u.email,
  name: u.name ?? "",
  phone: u.phone ?? null,
  email: u.email ?? null,
  since: new Date(u.createdAt).getTime(),
  profile: u.profile ?? {},
});
