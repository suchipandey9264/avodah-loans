import { randomBytes } from "node:crypto";
import { and, count, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { Router } from "express";
import { LOAN_TYPES } from "../data/loans.js";
import { ACTIVITY_LISTS, activities, applications, leads, lenders, users } from "../db/schema.js";
import { requireCaptcha } from "../lib/captcha.js";
import { db } from "../lib/db.js";
import { emi as emiFn, formatShort } from "../lib/emi.js";
import { HttpError, requireUser } from "../lib/http.js";
import { leadLimiter } from "../lib/limits.js";
import { activityItemBody, activityPut, applicationBody, callbackLead, creditLead, parse, profilePatch } from "../lib/validate.js";

// Per-user dashboard data (replaces the browser-only store in frontend/src/lib/activity.js)
// plus public lead forms (callback, credit report).

const r = Router();
const MAX_ITEMS = 100;
const json = (value) => sql`${JSON.stringify(value)}::jsonb`;

const toApp = (a) => ({
  ...a.details,
  ref: a.ref, id: a.lenderId, name: a.lenderName, type: a.type, loanAmount: a.loanAmount,
  tenureMonths: a.tenureMonths, rate: a.rate, emi: a.emi, emp: a.emp, pincode: a.pincode,
  status: a.status, stage: a.stage ?? null, ts: new Date(a.createdAt).getTime(),
});

// `stage` (new → login → documents → … set by CRM staff) comes from the CRM's migrations, not this schema:
// read it through to_jsonb so a database without that column gives null instead of an error.
const userApplications = (userId) =>
  db.select({ ...getTableColumns(applications), stage: sql`to_jsonb(${applications}) ->> 'stage'` })
    .from(applications).where(eq(applications.userId, userId)).orderBy(desc(applications.createdAt));

async function dashboard(userId) {
  const [[act], apps, [user]] = await Promise.all([
    db.select().from(activities).where(eq(activities.userId, userId)).limit(1),
    userApplications(userId),
    db.select({ profile: users.profile }).from(users).where(eq(users.id, userId)).limit(1),
  ]);
  const out = Object.fromEntries(ACTIVITY_LISTS.map((k) => [k, act?.[k] ?? []]));
  return { ...out, applications: apps.map(toApp), profile: user?.profile ?? {} };
}

/** Prepends `item` to one activity list, keeping the newest MAX_ITEMS. */
const pushItem = (userId, list, item) =>
  db
    .insert(activities)
    .values({ userId, [list]: [item] })
    .onConflictDoUpdate({
      target: activities.userId,
      set: { [list]: sql`jsonb_path_query_array(jsonb_build_array(${json(item)}) || ${activities[list]}, ${`$[0 to ${MAX_ITEMS - 1}]`}::jsonpath)` },
    });

/* ---------- logged-in user ---------- */

r.get("/me/activity", requireUser, async (req, res) => {
  res.json(await dashboard(req.user.id));
});

/** PUT /api/me/activity — replace activity lists (e.g. merge guest activity from the browser after login). */
r.put("/me/activity", requireUser, async (req, res) => {
  const body = parse(activityPut, req.body);
  const lists = Object.fromEntries(ACTIVITY_LISTS.filter((k) => body[k]).map((k) => [k, body[k]]));
  if (Object.keys(lists).length) {
    await db.insert(activities).values({ userId: req.user.id, ...lists }).onConflictDoUpdate({ target: activities.userId, set: lists });
  }
  if (body.profile) await setProfile(req.user.id, body.profile);
  res.json(await dashboard(req.user.id));
});

/** POST /api/me/activity/:list — prepend one item (search, saved offer, compare, …). */
r.post("/me/activity/:list", requireUser, async (req, res) => {
  const { list } = req.params;
  if (!ACTIVITY_LISTS.includes(list)) throw new HttpError(404, "Unknown activity list");
  const item = { ...parse(activityItemBody, req.body), ts: Date.now() };
  await pushItem(req.user.id, list, item);
  res.status(201).json(item);
});

/** Shallow-merges `patch` into the user's profile (keys already validated: no dots / $ operators). */
async function setProfile(userId, patch) {
  const set = { profile: sql`${users.profile} || ${json(patch)}` };
  if (typeof patch.name === "string" && patch.name) set.name = patch.name;
  // Only update while the merged profile stays small (stops one account growing its row without limit).
  const merged = sql`${users.profile} || ${json(patch)}`;
  const [u] = await db
    .update(users)
    .set(set)
    .where(and(eq(users.id, userId), sql`(select count(*) from jsonb_object_keys(${merged})) <= 60`))
    .returning({ profile: users.profile });
  if (!u) throw new HttpError(400, "Profile has too many fields");
  return u.profile;
}

r.patch("/me/profile", requireUser, async (req, res) => {
  res.json({ profile: await setProfile(req.user.id, parse(profilePatch, req.body)) });
});

/** POST /api/applications — apply to a lender offer. */
r.post("/applications", requireUser, async (req, res) => {
  // eslint-disable-next-line no-unused-vars
  const { id, name, type, loanAmount, tenureMonths, rate: _rate, emi: _emi, emp, pincode, ...details } = parse(applicationBody, req.body);
  delete details.ref; delete details.status; delete details.ts;
  if (JSON.stringify(details).length > 8000) throw new HttpError(400, "Application details are too large");

  // Price and limits come from the lender table, never from the browser (S2): unknown or inactive lenders, products
  // the lender doesn't offer, and amounts or tenures outside the loan type's and the product's limits are refused.
  const [lender] = await db.select({ name: lenders.name, products: lenders.products }).from(lenders)
    .where(and(eq(lenders.id, id), eq(lenders.active, true))).limit(1);
  const product = lender?.products.find((p) => p.type === type);
  if (!product) throw new HttpError(400, "This lender doesn't offer that loan right now", { fields: { id: "Not available" } });
  const loan = LOAN_TYPES.find((t) => t.id === type);
  const maxAmount = Math.min(loan.max, product.maxAmount);
  if (loanAmount < loan.min || loanAmount > maxAmount) {
    throw new HttpError(400, `Loan amount must be between ${formatShort(loan.min)} and ${formatShort(maxAmount)}`, { fields: { loanAmount: "Out of range" } });
  }
  const minYears = product.minTenure ?? 1;
  if (tenureMonths < minYears * 12 || tenureMonths > product.maxTenure * 12) {
    throw new HttpError(400, `Tenure must be between ${minYears} and ${product.maxTenure} years for this loan`, { fields: { tenureMonths: "Out of range" } });
  }

  const [{ n }] = await db.select({ n: count() }).from(applications).where(eq(applications.userId, req.user.id));
  if (n >= 50) throw new HttpError(429, "You have too many applications — contact support to apply for more");
  const [app] = await db
    .insert(applications)
    .values({
      ref: "AVD" + randomBytes(4).toString("hex").toUpperCase(),
      userId: req.user.id,
      contact: { name: req.user.name, phone: req.user.phone, email: req.user.email },
      lenderId: id, lenderName: lender.name, type, loanAmount, tenureMonths,
      rate: product.rate, emi: Math.round(emiFn(loanAmount, product.rate, tenureMonths)), emp, pincode, details,
    })
    .returning();
  res.status(201).json(toApp(app));
});

r.get("/applications", requireUser, async (req, res) => {
  res.json((await userApplications(req.user.id)).map(toApp));
});

/* ---------- public lead forms (rate-limited + captcha) ---------- */

function lead(kind, list, schema) {
  return async (req, res) => {
    const { name, phone, email, message, ...details } = parse(schema, req.body);
    // Independent writes: run them together (each is a network round trip to the database).
    await Promise.all([
      db.insert(leads).values({ kind, name, phone, email, message, details, userId: req.user?.id }),
      req.user && pushItem(req.user.id, list, { name, ts: Date.now() }),
    ]);
    // TODO: notify the sales team / CRM here.
    res.status(201).json({ ok: true });
  };
}

r.post("/leads/callback", leadLimiter, requireCaptcha("callback"), lead("callback", "callbacks", callbackLead));
r.post("/leads/credit-report", leadLimiter, requireCaptcha("credit_report"), lead("credit-report", "credit", creditLead));

export default r;
