import { z } from "zod";
import { EMPLOYMENT, LOAN_TYPES } from "../data/loans.js";
import { HttpError } from "./http.js";

// Request schemas. Keep the field rules in sync with frontend/src/lib/schemas.js.

export const phone = z.string({ error: "Enter a valid 10-digit mobile number" }).trim().regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number");
// Labels can't overlap, so matching is linear; the length check aborts first (SEC-01: a 100 KB "email" took 7–18 s of CPU).
export const EMAIL_RE = /^[^\s@]+@(?:[^\s@.]+\.)+[^\s@.]{2,}$/;
export const email = z
  .string({ error: "Enter a valid email address" })
  .trim()
  .toLowerCase()
  .max(254, { error: "Enter a valid email address", abort: true })
  .regex(EMAIL_RE, "Enter a valid email address");
export const personName = z
  .string({ error: "Enter your full name" })
  .trim()
  .min(2, "Enter your full name")
  .max(80, { error: "Name is too long", abort: true })
  // Letters plus combining marks, so Devanagari/Tamil names (vowel signs, viramas) pass (FSA-21). The CRM's own rule is still letters-only.
  .regex(/^\p{L}[\p{L}\p{M} .'-]*$/u, "Name can only contain letters, spaces and . ' -");
export const pan = z.string({ error: "PAN format: ABCDE1234F" }).trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, "PAN format: ABCDE1234F");
export const pincode = z.string({ error: "Enter a valid 6-digit pincode" }).trim().regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit pincode");
const loanType = z.enum(LOAN_TYPES.map((t) => t.id), { error: "Unknown loan type" });
const employment = z.enum(EMPLOYMENT.map((e) => e.id), { error: "Unknown employment type" });
const shortText = (max, error) => z.string({ error }).trim().max(max);

/* ---------- auth ---------- */
export const otpCode = z.string({ error: "Enter the 6-digit code" }).regex(/^\d{6}$/, "Enter the 6-digit code");
// Same name rule as every other form (FSA-03); empty keeps the account's current name.
export const verifyBody = z.object({ otp: otpCode, name: z.union([z.literal(""), personName]).optional().default("") });

/* ---------- lead forms ---------- */
export const callbackLead = z.object({
  name: personName,
  phone,
  email: email.optional(),
  message: shortText(1000).optional(),
});
export const creditLead = z.object({
  name: personName,
  phone,
  pan,
  consent: z.literal(true, { error: "Please give consent to fetch your report" }),
});

/* ---------- logged-in user data ---------- */
// Applications carry an offer snapshot; known fields are checked, the rest is kept but size-capped.
// Lender name, rate and EMI from the browser are only sanity-checked: the server recomputes them (S2).
export const applicationBody = z.looseObject({
  id: shortText(60, "Lender is required").min(1, "Lender is required"),
  name: shortText(120).optional(),
  type: loanType,
  loanAmount: z.coerce.number({ error: "Enter the loan amount" }).positive("Loan amount must be positive").max(1e10),
  tenureMonths: z.coerce.number({ error: "Enter the tenure in months" }).int("Tenure must be whole months").min(1).max(600),
  rate: z.coerce.number().min(0).max(100).optional(),
  emi: z.coerce.number().min(0).max(1e9).optional(),
  emp: employment.optional(),
  pincode: pincode.optional(),
});

// Profile: only the fields the website's own forms edit (SEC-03: customers must not set CRM-only fields such as
// aadhaarLast4, alternatePhone, state or permanentAddress; SEC-06: no unbounded nested data). "" or null clears a field.
const clearable = (s) => z.union([z.literal(""), z.null(), s]);
const text = shortText(500);
const amount = z.union([z.number().min(0).max(1e11), z.string().trim().regex(/^\d{0,12}$/, "Enter an amount in rupees")]);
const dob = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date of birth as YYYY-MM-DD")
  // Round-trip check: 2024-02-31 would otherwise roll over to a real date.
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d && new Date(d) <= new Date(), "Enter a valid date of birth");
const strict = (shape) => z.strictObject(shape, { error: (iss) => (iss.code === "unrecognized_keys" ? `This field can't be changed here: ${iss.keys.join(", ")}` : undefined) }).partial();
const employmentDetails = strict({
  company: clearable(text), companyType: clearable(text), sector: clearable(text), designation: clearable(text),
  monthlySalary: clearable(amount), salaryMode: clearable(text), salaryBank: clearable(text), experience: clearable(text),
  currentJobYears: clearable(text), officePincode: clearable(pincode), officialEmail: clearable(email),
  businessName: clearable(text), nature: clearable(text), constitution: clearable(text), businessYears: clearable(text),
  gst: clearable(text), turnover: clearable(amount), annualIncome: clearable(amount), itrYears: clearable(text),
  profession: clearable(text), practiceName: clearable(text), registration: clearable(text), workType: clearable(text),
  clients: clearable(text), monthlyPension: clearable(amount), existingEmi: clearable(amount), creditCards: clearable(text),
  defaults: clearable(text), updatedAt: z.number().int().positive(),
});
export const profilePatch = strict({
  name: clearable(personName), dob: clearable(dob),
  gender: clearable(z.enum(["Female", "Male", "Other", "Prefer not to say"], { error: "Choose a gender from the list" })),
  marital: clearable(z.enum(["Single", "Married", "Divorced", "Widowed"], { error: "Choose a marital status from the list" })),
  pan: clearable(pan), phone: clearable(phone), email: clearable(email),
  whatsappPref: clearable(z.enum(["Yes", "No"], { error: "Choose Yes or No" })),
  address: clearable(text), city: clearable(text), pincode: clearable(pincode), residence: clearable(text), residenceYears: clearable(text),
  emp: clearable(employment), employment: employmentDetails,
});

const activityItem = z.record(z.string().max(40), z.unknown()).refine((o) => JSON.stringify(o).length <= 4000, "Item is too large");
export const activityItemBody = activityItem;
export const activityPut = z.object({
  searches: z.array(activityItem).max(100).optional(),
  saved: z.array(activityItem).max(100).optional(),
  compares: z.array(activityItem).max(100).optional(),
  credit: z.array(activityItem).max(100).optional(),
  callbacks: z.array(activityItem).max(100).optional(),
  profile: profilePatch.optional(),
});

// Browser activity folded into the account at login (same list rules as above; no profile).
export const activityMerge = activityPut.omit({ profile: true });
// Which search (its query) or saved offer (its key) to remove.
export const activityKey = z.object({ key: z.string({ error: "Missing key" }).min(1, "Missing key").max(1000, "Key is too long") });

/* ---------- public tools ---------- */
export const offersQuery = z.object({
  type: loanType,
  amount: z.coerce.number({ error: "Amount must be a number" }).positive("Amount is required"),
  tenure: z.coerce.number({ error: "Tenure must be a number" }).int().min(1, "Tenure must be 1–30 years").max(30, "Tenure must be 1–30 years"),
  // Same minimum as the website's search form (FSA-11).
  income: z.coerce.number({ error: "Annual income must be a number" }).min(100000, "Annual income must be at least ₹1,00,000"),
});
export const emiBody = z.object({
  principal: z.number().positive().max(1e10),
  rate: z.number().min(0).max(100),
  months: z.number().int().min(1).max(600),
});

// "Empty or valid" choices (z.union) report a bare "Invalid input": show the real field rule's message instead (its last option).
const messageOf = (issue) => (issue.code === "invalid_union" && issue.errors?.at(-1)?.[0] ? messageOf(issue.errors.at(-1)[0]) : issue.message);

/** Parses `data` with `schema`, or throws a 400 with the first message plus every field's message. */
export function parse(schema, data) {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const fields = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join(".") || "_";
    fields[key] ??= messageOf(issue);
  }
  const first = result.error.issues[0];
  throw new HttpError(400, first ? messageOf(first) : "Invalid request", { fields });
}
