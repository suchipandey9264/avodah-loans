import { randomBytes } from "node:crypto";
import { and, count, desc, eq, getTableColumns, inArray, notInArray, sql } from "drizzle-orm";
import { Router } from "express";
import { LOAN_TYPES } from "../data/loans.js";
import { ACTIVITY_LISTS, LEAD_KINDS, activities, applications, leads, lenders, users } from "../db/schema.js";
import { requireCaptcha } from "../lib/captcha.js";
import { db } from "../lib/db.js";
import { emi as emiFn, formatShort } from "../lib/emi.js";
import { HttpError, requireUser } from "../lib/http.js";
import { leadLimiter } from "../lib/limits.js";
import { activityItemBody, activityKey, activityMerge, activityPut, applicationBody, callbackLead, creditLead, parse, profilePatch } from "../lib/validate.js";

// Per-user dashboard data (replaces the browser-only store in frontend/src/lib/activity.js)
// plus public lead forms (callback, credit report).

const r = Router();
const MAX_ITEMS = 100;
const CLOSED = ["rejected", "disbursed"]; // application statuses that no longer count as open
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

// The customer's own website-form requests with their CRM status (F10): only leads linked to this account (never matched
// by phone, so guest requests stay out), never deleted ones, newest 50. kind/name/user_id/created_at are base columns;
// ref/status/deleted_at come from the CRM's migrations, so they're read through to_jsonb (null-safe, like `stage`).
// Only what the customer needs is returned — no phone, email, details (PAN), owner, lost reason or notes.
const userRequests = (userId) =>
  db.select({
    ref: sql`to_jsonb(${leads}) ->> 'ref'`, kind: leads.kind, name: leads.name,
    status: sql`coalesce(to_jsonb(${leads}) ->> 'status', 'new')`, createdAt: leads.createdAt,
  }).from(leads)
    .where(and(eq(leads.userId, userId), inArray(leads.kind, LEAD_KINDS), sql`to_jsonb(${leads}) ->> 'deleted_at' is null`))
    .orderBy(desc(leads.createdAt)).limit(50);

async function dashboard(userId) {
  const [[act], apps, [user], reqs] = await Promise.all([
    db.select().from(activities).where(eq(activities.userId, userId)).limit(1),
    userApplications(userId),
    db.select({ profile: users.profile }).from(users).where(eq(users.id, userId)).limit(1),
    userRequests(userId),
  ]);
  const out = Object.fromEntries(ACTIVITY_LISTS.map((k) => [k, act?.[k] ?? []]));
  const requests = reqs.map(({ createdAt, ...r }) => ({ ...r, ts: new Date(createdAt).getTime() }));
  return { ...out, applications: apps.map(toApp), profile: user?.profile ?? {}, requests };
}

// Newest items kept per list (the website's own limits; older ones drop off).
const CAPS = { searches: 30, compares: 20 };
const cap = (list) => CAPS[list] ?? MAX_ITEMS;
// The field that identifies a search or a saved offer: saving it again replaces the older copy instead of adding one.
const KEY_FIELD = { searches: "query", saved: "key" };
// Identity of any item when merging browser activity: merging the same items again changes nothing (idempotent).
const IDENTITY = {
  searches: (x) => x.query, saved: (x) => x.key,
  compares: (x) => `${x.ts}|${(x.names ?? []).join(",")}`,
  credit: (x) => `${x.ts}|${x.name}`, callbacks: (x) => `${x.ts}|${x.name}`,
};

/** `list` (the stored column) without the items whose `field` equals `value`, order kept. */
const without = (list, field, value) =>
  sql`(select coalesce(jsonb_agg(e order by i), '[]'::jsonb) from jsonb_array_elements(${activities[list]}) with ordinality as t(e, i) where e ->> ${field} is distinct from ${String(value)})`;

/**
 * Prepends `item` to one activity list (removing an older copy of the same search / saved offer) and keeps the newest
 * `cap(list)`. One statement: ON CONFLICT DO UPDATE locks the row and builds on its current value, so two devices adding
 * at once both keep their items. Returns the updated list. `q` is the db or a transaction.
 */
const pushItem = async (userId, list, item, q = db) => {
  const k = KEY_FIELD[list];
  const rest = k && item[k] != null ? without(list, k, item[k]) : sql`${activities[list]}`;
  const [row] = await q
    .insert(activities)
    .values({ userId, [list]: [item] })
    .onConflictDoUpdate({
      target: activities.userId,
      set: { [list]: sql`jsonb_path_query_array(jsonb_build_array(${json(item)}) || ${rest}, ${`$[0 to ${cap(list) - 1}]`}::jsonpath)` },
    })
    .returning({ list: activities[list] });
  return row.list;
};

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

/** DELETE /api/me/activity — clear the five activity lists only (applications, profile, leads, documents are kept). */
r.delete("/me/activity", requireUser, async (req, res) => {
  const empty = Object.fromEntries(ACTIVITY_LISTS.map((k) => [k, []]));
  await db.update(activities).set(empty).where(eq(activities.userId, req.user.id)); // one atomic statement
  res.json(empty);
});

/**
 * POST /api/me/activity/merge — fold activity kept in a browser (guest, or the old per-phone copy) into the account.
 * Idempotent: items are matched by identity, so a retry after a lost answer adds nothing. One transaction holding the
 * row lock: adds, removes and clears from other devices wait for it and then build on its result.
 */
r.post("/me/activity/merge", requireUser, async (req, res) => {
  const body = parse(activityMerge, req.body);
  const lists = await db.transaction(async (tx) => {
    await tx.insert(activities).values({ userId: req.user.id }).onConflictDoNothing();
    const [row] = await tx.select().from(activities).where(eq(activities.userId, req.user.id)).for("update");
    const next = {};
    for (const k of ACTIVITY_LISTS) {
      const byId = new Map();
      for (const x of [...(body[k] ?? []), ...row[k]]) {
        const id = IDENTITY[k](x) ?? JSON.stringify(x);
        if (!byId.has(id) || (x.ts ?? 0) > (byId.get(id).ts ?? 0)) byId.set(id, x); // the newer copy wins
      }
      next[k] = [...byId.values()].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).slice(0, cap(k));
    }
    await tx.update(activities).set(next).where(eq(activities.userId, req.user.id));
    return next;
  });
  res.json(lists);
});

/** POST /api/me/activity/:list — prepend one item (search, saved offer, compare, …). Answers the item + the new `list`. */
r.post("/me/activity/:list", requireUser, async (req, res) => {
  const { list } = req.params;
  if (!ACTIVITY_LISTS.includes(list)) throw new HttpError(404, "Unknown activity list");
  const item = { ...parse(activityItemBody, req.body), ts: Date.now() };
  res.status(201).json({ ...item, list: await pushItem(req.user.id, list, item) });
});

/** DELETE /api/me/activity/:list?key=… — remove one search (by query) or saved offer (by key). One atomic statement. */
r.delete("/me/activity/:list", requireUser, async (req, res) => {
  const { list } = req.params;
  const k = KEY_FIELD[list];
  if (!k) throw new HttpError(404, "Only searches and saved offers can be removed one by one");
  const { key } = parse(activityKey, req.query);
  const [row] = await db.update(activities).set({ [list]: without(list, k, key) })
    .where(eq(activities.userId, req.user.id)).returning({ list: activities[list] });
  res.json({ list: row?.list ?? [] });
});

// Employment fields that belong to one type only: switching type clears the old type's, keeping shared ones
// (annualIncome, existing EMIs, credit cards, defaults).
const EMP_FIELDS = {
  salaried: ["company", "companyType", "designation", "monthlySalary", "salaryMode", "salaryBank", "experience", "currentJobYears", "officePincode", "officialEmail"],
  govt: ["company", "sector", "designation", "monthlySalary", "salaryMode", "salaryBank", "experience", "currentJobYears", "officePincode", "officialEmail"],
  business: ["businessName", "nature", "constitution", "businessYears", "gst", "turnover", "itrYears", "officePincode"],
  professional: ["profession", "practiceName", "registration", "businessYears", "officePincode"],
  freelancer: ["workType", "clients", "businessYears"],
  retired: ["company", "monthlyPension", "salaryMode", "salaryBank"],
};
// The CRM reads only employment.annualIncome (B-5): these types enter a monthly figure, saved as 12 × it.
const MONTHLY = { salaried: "monthlySalary", govt: "monthlySalary", retired: "monthlyPension" };

/**
 * Merges `details` into the stored employment record the way the CRM does (INT-03); "" or null clears a field.
 * `next.websiteAnnualIncome` remembers the income the website last saved: a stored income that differs from it was set
 * by CRM staff and is never replaced by a figure worked out from the salary (B-5).
 */
function mergeEmployment(current, next, details) {
  const emp = { ...(current.employment && typeof current.employment === "object" ? current.employment : {}) };
  if (next.emp !== current.emp) {
    for (const k of EMP_FIELDS[current.emp] ?? []) if (!EMP_FIELDS[next.emp]?.includes(k)) delete emp[k];
  }
  const websiteIncome = emp.annualIncome == null || String(emp.annualIncome) === String(next.websiteAnnualIncome);
  for (const [k, v] of Object.entries(details)) {
    if (v === "" || v === null) delete emp[k];
    else emp[k] = v;
  }
  const monthly = MONTHLY[next.emp];
  let income; // undefined: leave the income alone
  if ("annualIncome" in details) income = details.annualIncome; // typed by the customer
  else if (monthly && monthly in details && websiteIncome) income = details[monthly] === "" || details[monthly] === null ? null : String(Number(details[monthly]) * 12);
  if (income !== undefined) {
    if (income === "" || income === null) { delete emp.annualIncome; delete next.websiteAnnualIncome; }
    else { emp.annualIncome = String(income); next.websiteAnnualIncome = String(income); }
  }
  return emp;
}

/** Merges `patch` into the user's profile (keys already validated: no dots / $ operators). */
async function setProfile(userId, patch) {
  // eslint-disable-next-line no-unused-vars
  const { name: _name, employment: details, ...rest } = patch; // the name is the account's, owned by CRM staff (B-4)
  return db.transaction(async (tx) => {
    const [u] = await tx.select({ profile: users.profile }).from(users).where(eq(users.id, userId)).for("update");
    const current = u?.profile ?? {};
    const next = { ...current, ...rest };
    if (details || "emp" in rest) next.employment = mergeEmployment(current, next, details ?? {});
    if (next.employment && !Object.keys(next.employment).length) delete next.employment; // as the CRM does
    // Stops one account growing its row without limit.
    if (Object.keys(next).length > 60) throw new HttpError(400, "Profile has too many fields");
    await tx.update(users).set({ profile: next }).where(eq(users.id, userId));
    return next;
  });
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

  // One customer at a time (transaction-scoped lock, no schema change): the same open application — same lender, loan
  // type, amount and tenure, not rejected or disbursed — is returned instead of created twice, from any device (F4).
  const { app, created } = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${req.user.id}))`);
    const [open] = await tx
      .select({ ...getTableColumns(applications), stage: sql`to_jsonb(${applications}) ->> 'stage'` })
      .from(applications)
      .where(and(
        eq(applications.userId, req.user.id), eq(applications.lenderId, id), eq(applications.type, type),
        eq(applications.loanAmount, loanAmount), eq(applications.tenureMonths, tenureMonths),
        notInArray(applications.status, CLOSED), sql`coalesce(to_jsonb(${applications}) ->> 'stage', '') not in ('rejected', 'disbursed')`,
      ))
      .limit(1);
    if (open) return { app: open, created: false };
    const [{ n }] = await tx.select({ n: count() }).from(applications).where(eq(applications.userId, req.user.id));
    if (n >= 50) throw new HttpError(429, "You have too many applications — contact support to apply for more");
    const [row] = await tx
      .insert(applications)
      .values({
        ref: "AVD" + randomBytes(4).toString("hex").toUpperCase(),
        userId: req.user.id,
        contact: { name: req.user.name, phone: req.user.phone, email: req.user.email },
        lenderId: id, lenderName: lender.name, type, loanAmount, tenureMonths,
        rate: product.rate, emi: Math.round(emiFn(loanAmount, product.rate, tenureMonths)), emp, pincode, details,
      })
      .returning();
    return { app: row, created: true };
  });
  res.status(created ? 201 : 200).json(toApp(app));
});

r.get("/applications", requireUser, async (req, res) => {
  res.json((await userApplications(req.user.id)).map(toApp));
});

/* ---------- public lead forms (rate-limited + captcha) ---------- */

/** Validates the form before the hourly limit, so typing mistakes don't use up a visitor's allowance (FSA-12). */
const validLead = (schema) => (req, _res, next) => {
  req.lead = parse(schema, req.body);
  next();
};

// The CRM's open lead statuses (CRM/backend/src/crm/leads.js OPEN): one open lead per phone number, whatever the form (I5).
const OPEN_LEAD = ["new", "contacted", "interested", "docs_pending", "qualified"];
const DUPLICATE_LEAD = "We already have an open request associated with this number. Please wait for our team to follow up. There's no need to submit another request.";
const DUPLICATE_CREDIT = `${DUPLICATE_LEAD} You can discuss your credit-report request with the advisor handling your existing enquiry.`;

function lead(kind, list) {
  return async (req, res) => {
    const { name, phone, email, message, ...details } = req.lead;
    // One transaction: if the activity entry fails, the lead isn't saved either, so a retry can't duplicate it (INT-08).
    await db.transaction(async (tx) => {
      // One website request per number at a time, then the CRM's rule: no second open (not converted/lost/deleted) lead.
      // status and deleted_at are CRM-owned columns: read through to_jsonb. The refusal says nothing about the existing lead.
      // shortcut: CRM staff creating a lead at the same moment don't take this lock; a CRM-owned unique index would close that.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`lead:${phone}`}))`);
      const { rows } = await tx.execute(sql`select 1 from ${leads} where ${leads.phone} = ${phone}
        and to_jsonb(${leads}) ->> 'deleted_at' is null
        and coalesce(to_jsonb(${leads}) ->> 'status', 'new') in (${sql.join(OPEN_LEAD.map((st) => sql`${st}`), sql`, `)}) limit 1`);
      if (rows.length) throw new HttpError(409, kind === "credit-report" ? DUPLICATE_CREDIT : DUPLICATE_LEAD);
      await tx.insert(leads).values({ kind, name, phone, email, message, details, userId: req.user?.id });
      if (req.user) await pushItem(req.user.id, list, { name, ts: Date.now() }, tx);
    });
    // TODO: notify the sales team / CRM here.
    res.status(201).json({ ok: true });
  };
}

r.post("/leads/callback", validLead(callbackLead), leadLimiter, requireCaptcha("callback"), lead("callback", "callbacks"));
r.post("/leads/credit-report", validLead(creditLead), leadLimiter, requireCaptcha("credit_report"), lead("credit-report", "credit"));

export default r;
