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

/** Reads the Bearer token and attaches req.user (or null). */
export async function session(req, _res, next) {
  req.user = null;
  req.tokenHash = null;
  req.authUnavailable = false;
  const token = req.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return next();
  const tokenHash = sha256(token);
  let row;
  try {
    [row] = await db
      .select({ user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          gt(sessions.expiresAt, new Date()),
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
  }
  next();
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
