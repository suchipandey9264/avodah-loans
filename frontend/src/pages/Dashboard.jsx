import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { contactLabel, useAuth } from "../lib/auth";
import { api, getToken } from "../lib/api";
import { clearActivity, reloadActivity, removeSearch, toggleSaved, updateProfile, useActivity } from "../lib/activity";
import { EMPLOYMENT, LOAN_TYPES, empById, loanById, useLenders } from "../lib/loans";
import { formatINR, formatShort } from "../lib/emi";
import { emailSchema, panSchema, phoneSchema, pincodeSchema } from "../lib/schemas";
import { gsap, useGSAP, MOTION_OK } from "../lib/motion";
import { Icon, LenderLogo, LoanIcon } from "../components/ui";

const TABS = [
  { id: "overview", label: "Overview", icon: "LayoutDashboard" },
  { id: "applications", label: "Applications", icon: "FileText" },
  { id: "documents", label: "Documents", icon: "FileUp" },
  { id: "saved", label: "Saved offers", icon: "Heart" },
  { id: "searches", label: "Search history", icon: "History" },
  { id: "requests", label: "Requests", icon: "Activity" },
  { id: "employment", label: "Employment", icon: "Briefcase" },
  { id: "profile", label: "Personal details", icon: "UserRound" },
];

const STAGES = ["Submitted", "Advisor call", "Documents", "Sanction", "Disbursal"];
const BORROW_TYPES = ["home", "lap", "business", "car", "personal", "education"];
const EXPERIENCE = ["Less than 1 year", "1–2 years", "2–3 years", "3–5 years", "5–10 years", "10+ years"];

const rtf = new Intl.RelativeTimeFormat("en-IN", { numeric: "auto" });
function ago(ts) {
  const s = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(s);
  if (abs < 60) return rtf.format(s, "second");
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 86400), "day");
}
const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });
const inr = new Intl.NumberFormat("en-IN");
/** A search's best rate; null when it found no offers (F7). */
const pct = (rate) => (Number.isFinite(rate) ? `${rate.toFixed(2)}%` : "—");
/**
 * Saves to the account, then shows what the server stored; throws the server's message, leaving the screen unchanged
 * (FSA-05, FSA-06). The offline demo (no token) saves `local` on this device only.
 */
async function saveProfile(patch, local = patch) {
  if (!getToken()) return updateProfile(local);
  const { profile } = await api.updateProfile(patch);
  updateProfile(profile);
}
// The same rules as the server (backend/src/lib/validate.js), checked before sending.
const PROFILE_RULES = { pan: panSchema, phone: phoneSchema, email: emailSchema, pincode: pincodeSchema };

/** Monthly income lenders will use, from the employment details. */
function monthlyIncome(e = {}) {
  const n = (v) => Number(v) || 0;
  return n(e.monthlySalary) || n(e.monthlyPension) || n(e.annualIncome) / 12 || 0;
}
/** Rough home-loan eligibility: 50% FOIR minus existing EMIs, 8.5% for 20 years. */
function eligibleAmount(income, emis) {
  const room = income * 0.5 - (Number(emis) || 0);
  if (room <= 0) return 0;
  const r = 8.5 / 12 / 100, n = 240, f = Math.pow(1 + r, n);
  return (room * (f - 1)) / (r * f);
}

/* ---------- Small building blocks ---------- */

function Empty({ icon, title, text, to, cta }) {
  return (
    <div className="rounded-2xl border border-dashed border-brand-200 bg-white p-10 text-center">
      <span className="mx-auto grid size-11 place-items-center rounded-2xl bg-brand-50 text-brand-700"><Icon name={icon} size={26} /></span>
      <p className="mt-4 font-display text-lg font-bold">{title}</p>
      <p className="mx-auto mt-1 max-w-sm text-muted">{text}</p>
      {to && <Link to={to} className="btn-primary mt-4">{cta}</Link>}
    </div>
  );
}


// CRM lead statuses as the customer sees them (F10). A status the CRM adds later shows as "In progress".
const REQUEST_STATUS = { new: "New request", contacted: "Contacted", interested: "Interested", docs_pending: "Documents pending", qualified: "Qualified", converted: "Converted", lost: "Request closed" };
// Requests from the server carry a CRM status; the offline demo's browser-only requests have none ("Requested").
const requestStatus = (r) => (r.status ? REQUEST_STATUS[r.status] ?? "In progress" : "Requested");

/** One request type (credit reports, callbacks): what it is, past requests with status, and how to make one. */
function RequestCard({ icon, tone, title, sub, list, label, to, cta }) {
  return (
    <section className="dash-anim flex flex-col rounded-2xl border border-line bg-white p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <span className={`grid size-10 shrink-0 place-items-center rounded-xl text-white shadow-md ${tone}`}><Icon name={icon} size={18} /></span>
        <div className="min-w-0 flex-1 leading-tight">
          <h3 className="flex items-center gap-2 text-base font-bold">
            {title}
            {list.length > 0 && <span className="rounded-full bg-brand-50 px-2 text-xs font-semibold text-brand-700 tabular-nums">{list.length}</span>}
          </h3>
          <p className="mt-1 text-sm text-muted">{sub}</p>
        </div>
      </div>

      {list.length ? (
        <ul className="mt-4 grid gap-2">
          {list.map((r) => (
            <li key={r.ref ?? r.ts} className="flex items-center gap-3 rounded-xl bg-brand-50/50 px-3 py-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-white text-brand-700 ring-1 ring-brand-100"><Icon name="Check" size={14} strokeWidth={2.5} /></span>
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-sm font-medium">{label(r)}</span>
                <span className="text-xs text-muted">{ago(r.ts)}</span>
              </span>
              <span className="shrink-0 rounded-full bg-white px-2.5 py-0.5 text-xs font-semibold text-brand-700 ring-1 ring-brand-200">{requestStatus(r)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 rounded-xl border border-dashed border-brand-200 bg-brand-50/40 px-3 py-2.5 text-sm text-muted">No requests yet.</p>
      )}

      <Link to={to} className="mt-4 inline-flex min-h-10 items-center justify-center gap-1.5 self-start rounded-xl bg-brand-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-brand-800">
        {list.length ? "Request again" : cta} <Icon name="ArrowRight" size={14} />
      </Link>
    </section>
  );
}

/** Comparisons the user opened on the offers page: loan type, the lenders side by side, and a way back in. */
function Comparisons({ list }) {
  const { lenders } = useLenders();
  return (
    <section className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-bold">
          <Icon name="Scale" size={20} className="text-brand-700" />
          Comparisons
          {list.length > 0 && <span className="rounded-full bg-brand-50 px-2 text-xs font-semibold text-brand-700 tabular-nums">{list.length}</span>}
        </h3>
        <Link to="/search" className="inline-flex items-center gap-1 text-sm font-semibold text-brand-700 hover:underline">
          New comparison <Icon name="ArrowRight" size={14} />
        </Link>
      </div>

      {list.length ? (
        <ul className="mt-4 grid gap-3">
          {list.map((c) => {
            const type = loanById(c.type);
            return (
              <li key={c.ts} className="rounded-xl border border-line bg-brand-50/40 p-3 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <LoanIcon name={type.icon} size={16} className="size-8" />
                    <div className="leading-tight">
                      <p className="text-sm font-semibold">{type.label}</p>
                      <p className="text-xs text-muted">{c.names.length} lenders · {ago(c.ts)}</p>
                    </div>
                  </div>
                  <Link to={`/search?type=${type.id}`} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-white px-3 text-xs font-semibold text-brand-700 ring-1 ring-brand-200 transition-colors hover:bg-brand-50">
                    <Icon name="RotateCcw" size={13} /> Compare again
                  </Link>
                </div>

                {/* Lenders side by side, "vs" between them */}
                <ol className="mt-3 flex flex-wrap items-center gap-2" aria-label="Lenders compared">
                  {c.names.map((name, i) => {
                    const l = lenders?.find((x) => x.name === name);
                    return (
                      <li key={name} className="flex items-center gap-2">
                        {i > 0 && <span aria-hidden="true" className="grid size-6 place-items-center rounded-full bg-brand-700 text-[10px] font-bold text-white">vs</span>}
                        <span className="flex items-center gap-2 rounded-lg bg-white py-1.5 pr-3 pl-1.5 ring-1 ring-line">
                          <span className="grid h-7 w-10 place-items-center">
                            {l ? <LenderLogo logo={l.logo} name={l.name} className="max-h-full max-w-full object-contain" /> : <Icon name="Landmark" size={16} className="text-muted" />}
                          </span>
                          <span className="text-sm font-medium">{name}</span>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-brand-200 bg-brand-50/40 p-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-white text-brand-700 ring-1 ring-brand-100"><Icon name="Scale" size={18} /></span>
          <p className="flex-1 text-sm text-muted">Tick up to 3 offers on the results page to compare rates, EMIs and fees side by side.</p>
        </div>
      )}
    </section>
  );
}

function SectionTitle({ title, sub, action }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-xl font-bold">{title}</h2>
        {sub && <p className="mt-1 text-muted">{sub}</p>}
      </div>
      {action}
    </div>
  );
}

function Text({ label, name, defaultValue, hint, className = "", ...rest }) {
  return (
    <label className={`grid content-start gap-1.5 text-sm font-medium ${className}`}>
      {label}
      <input name={name} defaultValue={defaultValue ?? ""} className="field min-h-10 px-3.5 text-[15px]" {...rest} />
      {hint && <span className="text-xs font-normal text-muted">{hint}</span>}
    </label>
  );
}

function Select({ label, name, defaultValue, options, className = "" }) {
  return (
    <label className={`grid content-start gap-1.5 text-sm font-medium ${className}`}>
      {label}
      <span className="relative">
        <select name={name} defaultValue={defaultValue ?? ""} className="field min-h-10 appearance-none px-3.5 pr-10 text-[15px]">
          <option value="">Select</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <Icon name="ChevronDown" size={16} className="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-muted" />
      </span>
    </label>
  );
}

/** ₹ amount input with Indian digit grouping. */
function Rupees({ label, name, defaultValue, hint, onValue, className = "" }) {
  const [v, setV] = useState(Number(defaultValue) || 0);
  return (
    <label className={`grid content-start gap-1.5 text-sm font-medium ${className}`}>
      {label}
      <span className="flex items-center rounded-xl border border-line bg-white px-4 transition-colors focus-within:border-brand-500 focus-within:ring-4 focus-within:ring-brand-100">
        <span className="font-semibold text-muted">₹</span>
        <input
          inputMode="numeric"
          value={v ? inr.format(v) : ""}
          onChange={(e) => { const n = Number(e.target.value.replace(/\D/g, "").slice(0, 11)); setV(n); onValue?.(n); }}
          className="min-h-10 w-full bg-transparent px-2 text-[15px] tabular-nums outline-none"
        />
        <input type="hidden" name={name} value={v || ""} />
        {v >= 1e5 && <span className="shrink-0 text-xs font-semibold text-brand-700">{formatShort(v)}</span>}
      </span>
      {hint && <span className="text-xs font-normal text-muted">{hint}</span>}
    </label>
  );
}

function Fieldset({ icon, title, sub, children }) {
  return (
    <fieldset className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
      <legend className="sr-only">{title}</legend>
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700"><Icon name={icon} size={20} /></span>
        <div>
          <p className="font-display text-base font-bold">{title}</p>
          {sub && <p className="text-sm text-muted">{sub}</p>}
        </div>
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

// The CRM stage (or, for older rows, the customer-facing status) → index of the STAGES step in progress; 5 = all done.
const STAGE_STEP = { new: 1, login: 1, documents: 2, credit_review: 3, sanctioned: 4, disbursed: 5 };
const STATUS_STEP = { submitted: 1, in_review: 2, approved: 4, disbursed: 5 };

function ApplicationCard({ a }) {
  const t = loanById(a.type);
  const { lenders } = useLenders();
  const logo = a.logo ?? lenders?.find((l) => l.id === a.lenderId)?.logo; // applications from the server carry no logo
  const rejected = (a.stage ?? a.status) === "rejected";
  const stage = STAGE_STEP[a.stage] ?? STATUS_STEP[a.status] ?? 1;
  return (
    <li className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Link to={`/lenders/${a.lenderId}`} className="flex items-center gap-3">
          <span className="grid h-12 w-16 shrink-0 place-items-center rounded-xl bg-white p-1 ring-1 ring-line">{logo ? <LenderLogo logo={logo} name={a.name} className="max-h-full max-w-full object-contain" /> : <Icon name="Landmark" size={20} className="text-muted" />}</span>
          <span className="leading-tight">
            <span className="block font-bold hover:text-brand-700">{a.name}</span>
            <span className="text-sm text-muted">{t.label} · applied {ago(a.ts)}</span>
          </span>
        </Link>
        <span className="rounded-lg bg-brand-50 px-3 py-1 text-xs">Ref <strong className="tabular-nums">{a.ref}</strong></span>
      </div>
      <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
        <div><dt className="text-xs text-muted">Amount</dt><dd className="font-semibold tabular-nums">{formatShort(a.amount)}</dd></div>
        {/* Files created by CRM staff can have no rate or EMI yet */}
        <div><dt className="text-xs text-muted">Rate from</dt><dd className="font-semibold tabular-nums">{a.rate != null ? `${a.rate.toFixed(2)}%` : "—"}</dd></div>
        <div><dt className="text-xs text-muted">EMI · {a.tenure} yrs</dt><dd className="font-semibold tabular-nums">{a.emi ? formatINR(a.emi) : "—"}</dd></div>
      </dl>
      <ol className="mt-4 grid grid-cols-5 gap-1" aria-label="Application progress">
        {STAGES.map((s, i) => {
          const done = i < stage;
          const current = !rejected && i === stage; // a rejected file has no step in progress
          return (
            <li key={s} className="text-center" aria-current={current ? "step" : undefined}>
              <span className={`block h-1.5 rounded-full ${done ? "bg-success" : current ? "bg-brand-500" : "bg-line"}`} />
              <span className={`mt-2 block text-[11px] leading-tight sm:text-xs ${done ? "font-semibold text-success" : current ? "font-semibold text-ink" : "text-muted"}`}>
                {done && <Icon name="Check" size={11} strokeWidth={3} className="mr-0.5 inline" />}{s}
              </span>
            </li>
          );
        })}
      </ol>
      {rejected ? (
        <p className="mt-4 flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200"><Icon name="TriangleAlert" size={16} className="shrink-0" /> <span>{a.name} couldn’t approve this application. <Link to={`/search?type=${a.type}`} className="font-semibold underline">Compare other offers</Link> or talk to your advisor.</span></p>
      ) : stage === 5 ? (
        <p className="mt-4 flex items-center gap-2 rounded-xl bg-green-50 px-3 py-2 text-sm text-success ring-1 ring-green-200"><Icon name="CircleCheck" size={16} className="shrink-0" /> <span>Loan disbursed.</span></p>
      ) : (
        <p className="mt-4 flex items-center gap-2 rounded-xl bg-brand-50 px-3 py-2 text-sm text-brand-800 ring-1 ring-brand-100">
          <Icon name={stage === 1 ? "PhoneCall" : "Clock"} size={16} className="shrink-0" />
          {stage === 1 ? (
            <span>Next: a loan advisor will call you. <Link to={`/dashboard?tab=documents&loan=${a.type}`} className="font-semibold underline">Upload your documents</Link> to speed it up.</span>
          ) : stage === 2 ? (
            <span>Next: documents. <Link to={`/dashboard?tab=documents&loan=${a.type}`} className="font-semibold underline">Upload your documents</Link> so {a.name} can review them.</span>
          ) : (
            <span>Next: {STAGES[stage].toLowerCase()}. Your advisor will keep you posted.</span>
          )}
        </p>
      )}
    </li>
  );
}

/* ---------- Documents tab ---------- */

// Same ids as the CRM's DOCUMENT_TYPES; `only` shows a type to one employment group.
const DOC_KINDS = [
  { id: "pan", label: "PAN card", icon: "IdCard", hint: "Front side, all details readable" },
  { id: "aadhaar", label: "Aadhaar", icon: "IdCard", hint: "Front and back — you can mask the first 8 digits" },
  { id: "photo", label: "Photograph", icon: "UserRound", hint: "Recent passport-size photo" },
  { id: "address_proof", label: "Address proof", icon: "House", hint: "Passport, utility bill or rent agreement, if Aadhaar has an old address" },
  { id: "salary_slip", label: "Salary slips", icon: "IndianRupee", hint: "Last 3 months", only: "salaried" },
  { id: "form16", label: "Form 16", icon: "FileText", hint: "Latest year, from your employer", only: "salaried" },
  { id: "itr", label: "Income tax returns", icon: "FileText", hint: { salaried: "Latest ITR, if you have one", self: "Last 2 years, with computation of income" } },
  { id: "bank_statement", label: "Bank statements", icon: "Landmark", hint: { salaried: "Last 6 months, from your salary account", self: "Last 12 months, from your main business account" } },
  { id: "property", label: "Property papers", icon: "Building", hint: "Sale agreement or title deed, and the approved building plan" },
  { id: "other", label: "Other documents", icon: "FileText", hint: "Anything else your advisor asks for" },
];
// Papers specific to a loan that have no type of their own in the CRM: they go under "Other documents".
const LOAN_EXTRAS = {
  home: "Allotment letter, builder’s NOC or anything else your advisor asks for",
  lap: "Latest property tax receipt or anything else your advisor asks for",
  personal: "Offer letter or anything else your advisor asks for",
  education: "Admission letter, fee structure and the co-applicant’s KYC",
  gold: "Nothing else needed — your gold is valued at the branch",
  business: "GST / Udyam registration and business address proof",
  car: "Car quotation or proforma invoice from the dealer",
};
/** Same rule as the CRM's requiredDocuments(): KYC, income proof by employment type, property papers for secured loans. */
const requiredDocs = (group, loan) =>
  ["pan", "aadhaar", "address_proof", group === "self" ? "itr" : "salary_slip", "bank_statement", ...(["home", "lap"].includes(loan) ? ["property"] : [])];
const DOC_STATUS = {
  uploaded: { label: "In review", cls: "bg-white text-brand-700 ring-brand-200" },
  verified: { label: "Verified", cls: "bg-green-50 text-success ring-green-200" },
  rejected: { label: "Rejected", cls: "bg-red-50 text-red-700 ring-red-200" },
};
const DOC_TYPES = ["application/pdf", "image/jpeg", "image/png"];
const DOC_MAX = 5 * 1024 * 1024;
const fileSize = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function DocumentsForm({ group = "salaried", loan, onLoan, onSaved }) {
  const [docs, setDocs] = useState(null); // null while loading
  const [busy, setBusy] = useState(""); // kind being uploaded, or the id of a document being deleted
  const [error, setError] = useState("");

  useEffect(() => {
    api.documents().then(setDocs, (err) => { setDocs([]); setError(err.message); });
  }, []);

  const upload = async (kind, input) => {
    const files = [...input.files];
    input.value = ""; // lets the same file be picked again
    if (!files.length) return;
    const bad = files.find((f) => !DOC_TYPES.includes(f.type) || f.size > DOC_MAX);
    if (bad) return setError(`${bad.name}: only PDF, JPG or PNG files up to 5 MB.`);
    setError("");
    setBusy(kind);
    try {
      for (const f of files) {
        const doc = await api.uploadDocument(kind, f);
        setDocs((d) => [doc, ...d]);
      }
      onSaved(files.length > 1 ? `${files.length} documents uploaded` : "Document uploaded");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const view = async (doc) => {
    const tab = window.open("", "_blank"); // open now: browsers block pop-ups opened after a network wait
    try {
      const url = URL.createObjectURL(await api.documentFile(doc.id));
      if (tab) tab.location = url;
      else window.location.assign(url);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      tab?.close();
      setError(err.message);
    }
  };

  const remove = async (doc) => {
    setBusy(doc.id);
    try {
      await api.deleteDocument(doc.id);
      setDocs((d) => d.filter((x) => x.id !== doc.id));
      onSaved("Document deleted");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const needed = requiredDocs(group, loan);
  const required = needed.map((id) => DOC_KINDS.find((k) => k.id === id));
  // Optional types for this profile; property papers only for secured loans, unless already uploaded.
  const optional = DOC_KINDS.filter((k) => !needed.includes(k.id) && (!k.only || k.only === group) && (k.id !== "property" || docs?.some((d) => d.kind === "property")));
  const doneCount = required.filter((k) => docs?.some((d) => d.kind === k.id && d.status !== "rejected")).length;

  const card = (k, hint) => {
    const mine = docs?.filter((d) => d.kind === k.id) ?? [];
    const done = mine.some((d) => d.status !== "rejected");
    const uploading = busy === k.id;
    const locked = uploading || !docs;
    return (
      <li key={k.id} className="dash-anim flex flex-col rounded-2xl border border-line bg-white p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <span className={`grid size-10 shrink-0 place-items-center rounded-xl ${done ? "bg-green-50 text-success" : "bg-brand-50 text-brand-700"}`}>
            <Icon name={done ? "CircleCheck" : k.icon} size={20} />
          </span>
          <div className="min-w-0 flex-1 leading-tight">
            <p className="font-display text-base font-bold">{k.label}</p>
            <p className="mt-1 text-sm text-muted">{hint ?? (typeof k.hint === "string" ? k.hint : k.hint[group] ?? k.hint.salaried)}</p>
          </div>
        </div>

        {mine.length > 0 && (
          <ul className="mt-4 grid gap-2">
            {mine.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-brand-50/50 py-1.5 pr-1.5 pl-3">
                <Icon name="FileText" size={16} className="shrink-0 text-brand-700" />
                <button type="button" onClick={() => view(d)} className="min-w-0 flex-1 text-left leading-tight hover:text-brand-700" aria-label={`Open ${d.name}`}>
                  <span className="block truncate text-sm font-medium">{d.name}</span>
                  <span className="text-xs text-muted">{fileSize(d.size)} · {ago(d.ts)}</span>
                </button>
                <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${(DOC_STATUS[d.status] ?? DOC_STATUS.uploaded).cls}`}>{(DOC_STATUS[d.status] ?? DOC_STATUS.uploaded).label}</span>
                {d.status !== "verified" && <button type="button" onClick={() => remove(d)} disabled={busy === d.id} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-red-50 hover:text-red-700 disabled:opacity-50" aria-label={`Delete ${d.name}`}>
                  <Icon name={busy === d.id ? "LoaderCircle" : "Trash2"} size={16} className={busy === d.id ? "animate-spin" : ""} />
                </button>}
                {d.status === "rejected" && d.note && <p className="w-full pb-1 text-xs text-red-700">{d.note}</p>}
              </li>
            ))}
          </ul>
        )}

        <label className={`mt-4 inline-flex min-h-10 cursor-pointer items-center justify-center gap-1.5 self-start rounded-xl px-4 text-sm font-semibold ring-1 transition-colors focus-within:ring-4 focus-within:ring-brand-200 ${done ? "text-brand-700 ring-brand-200 hover:bg-brand-50" : "bg-brand-700 text-white ring-brand-700 hover:bg-brand-800"} ${locked ? "pointer-events-none opacity-60" : ""}`}>
          <Icon name={uploading ? "LoaderCircle" : "Upload"} size={16} className={uploading ? "animate-spin" : ""} />
          {uploading ? "Uploading…" : done ? "Add another" : mine.length ? "Upload again" : "Upload"}
          <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" className="sr-only" disabled={locked} aria-label={`Upload ${k.label.toLowerCase()}`} onChange={(e) => upload(k.id, e.currentTarget)} />
        </label>
      </li>
    );
  };

  return (
    <div className="grid gap-4">
      <p className="dash-anim flex items-center gap-2 rounded-xl bg-brand-50 px-3 py-2 text-sm text-brand-800 ring-1 ring-brand-100">
        <Icon name="Lock" size={16} className="shrink-0" /> PDF, JPG or PNG, up to 5 MB each. Only you and your loan advisor can see them.
      </p>
      {error && (
        <p role="alert" className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200">
          <Icon name="TriangleAlert" size={16} className="shrink-0" /> {error}
        </p>
      )}
      {/* Loan picker: the checklist below follows the loan chosen here */}
      <div className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
        <p className="font-display text-base font-bold" id="doc-loan">Which loan are these for?</p>
        <div className="no-scrollbar mt-3 flex gap-2 overflow-x-auto pb-1" role="radiogroup" aria-labelledby="doc-loan">
          {LOAN_TYPES.map((t) => {
            const on = t.id === loan;
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onLoan(t.id)}
                className={`inline-flex min-h-10 shrink-0 items-center gap-2 rounded-xl px-3.5 text-sm font-semibold ring-1 transition-colors ${on ? "bg-brand-700 text-white ring-brand-700" : "bg-white text-ink ring-line hover:ring-brand-300"}`}
              >
                <Icon name={t.icon} size={16} /> {t.label}
              </button>
            );
          })}
        </div>
        <div className="mt-4 flex items-center gap-3">
          <span className="h-2 flex-1 overflow-hidden rounded-full bg-brand-100" role="progressbar" aria-valuenow={doneCount} aria-valuemin={0} aria-valuemax={required.length} aria-label={`Required documents for ${loanById(loan).label}`}>
            <span className="block h-full rounded-full bg-brand-600 transition-[width] duration-500" style={{ width: `${(doneCount / required.length) * 100}%` }} />
          </span>
          <span className="shrink-0 text-sm font-semibold tabular-nums">{doneCount} of {required.length} required</span>
        </div>
      </div>

      <section aria-labelledby="doc-required">
        <h3 id="doc-required" className="text-base font-bold">Required for your {loanById(loan).label.toLowerCase()}</h3>
        <ul className="mt-3 grid gap-4 md:grid-cols-2">{required.map((k) => card(k))}</ul>
      </section>

      <section aria-labelledby="doc-optional">
        <h3 id="doc-optional" className="text-base font-bold">Also helpful</h3>
        <p className="mt-0.5 text-sm text-muted">Not needed to start, but they can speed up approval.</p>
        <ul className="mt-3 grid gap-4 md:grid-cols-2">{optional.map((k) => card(k, k.id === "other" ? LOAN_EXTRAS[loan] : undefined))}</ul>
      </section>
    </div>
  );
}

/* ---------- Employment tab ---------- */

function EmploymentForm({ profile, onSaved }) {
  const [emp, setEmp] = useState(profile.emp || "");
  const [saving, setSaving] = useState(false);
  const e = profile.employment ?? {};
  const [income, setIncome] = useState(monthlyIncome(e));
  const [emis, setEmis] = useState(Number(e.existingEmi) || 0);
  const info = empById(emp);
  const { lenders } = useLenders();
  // Banks from the CRM's lender list. The saved bank stays an option even if it's no longer listed (renamed, deactivated
  // or still loading), so saving this form never changes it.
  const banks = [...new Set([...(lenders ?? []).filter((l) => l.kind?.includes("Bank")).map((l) => l.name), e.salaryBank].filter((b) => b && b !== "Other bank"))].sort();
  const group = info?.group;
  const est = eligibleAmount(income, emis);

  const save = async (ev) => {
    ev.preventDefault();
    const form = Object.fromEntries([...new FormData(ev.currentTarget)].map(([k, v]) => [k, String(v).trim()]));
    const updatedAt = Date.now();
    // Only what was edited ("" clears a field): the server merges it, so an untouched field can't overwrite a newer
    // CRM correction (INT-03, B-5). Switching type clears the old type's fields on the server.
    const changed = Object.fromEntries(Object.entries(form).filter(([k, v]) => v !== String(e[k] ?? "")));
    const patch = { ...(emp !== (profile.emp || "") && { emp }), employment: { ...changed, updatedAt } };
    const local = { emp, employment: { ...Object.fromEntries(Object.entries(form).filter(([, v]) => v !== "")), updatedAt } };
    setSaving(true);
    try {
      await saveProfile(patch, local);
      onSaved("Employment details saved");
    } catch (err) {
      onSaved(err.message, true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px] xl:items-start">
      <div className="grid gap-4">
        <fieldset className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
          <legend className="sr-only">Employment type</legend>
          <p className="font-display text-base font-bold">How are you employed?</p>
          <p className="text-sm text-muted">Lenders ask different questions for each profile.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="Employment type">
            {EMPLOYMENT.map((x) => {
              const on = emp === x.id;
              return (
                <button
                  key={x.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setEmp(x.id)}
                  className={`flex min-h-16 items-center gap-3 rounded-2xl border-2 p-3 text-left transition-colors ${on ? "border-brand-700 bg-brand-50" : "border-line hover:border-brand-300"}`}
                >
                  <span className={`grid size-10 shrink-0 place-items-center rounded-xl ${on ? "bg-brand-700 text-white" : "bg-brand-50 text-brand-700"}`}><Icon name={x.icon} size={20} /></span>
                  <span className="text-sm leading-tight font-semibold">{x.label}</span>
                </button>
              );
            })}
          </div>
        </fieldset>

        {(emp === "salaried" || emp === "govt") && (
          <Fieldset key={emp} icon={emp === "govt" ? "Landmark" : "Building"} title={emp === "govt" ? "Your government / PSU job" : "Your job"} sub="Exactly as on your salary slip.">
            <Text label={emp === "govt" ? "Department / organisation" : "Company name"} name="company" defaultValue={e.company} autoComplete="organization" className="sm:col-span-2" />
            {emp === "salaried" && <Select label="Company type" name="companyType" defaultValue={e.companyType} options={["Private limited", "Public limited", "MNC", "Partnership / LLP", "Proprietorship", "Startup"]} />}
            {emp === "govt" && <Select label="Sector" name="sector" defaultValue={e.sector} options={["Central government", "State government", "Defence / police", "PSU", "Public sector bank", "Local body"]} />}
            <Text label="Designation" name="designation" defaultValue={e.designation} autoComplete="organization-title" />
            <Rupees label="Net monthly salary (in hand)" name="monthlySalary" defaultValue={e.monthlySalary} onValue={setIncome} />
            <Select label="Salary received via" name="salaryMode" defaultValue={e.salaryMode} options={["Bank transfer", "Cheque", "Cash"]} />
            <Select label="Salary account bank" name="salaryBank" defaultValue={e.salaryBank} options={[...banks, "Other bank"]} />
            <Select label="Total work experience" name="experience" defaultValue={e.experience} options={EXPERIENCE} />
            <Select label="Years in current job" name="currentJobYears" defaultValue={e.currentJobYears} options={EXPERIENCE} />
            <Text label="Office pincode" name="officePincode" defaultValue={e.officePincode} inputMode="numeric" maxLength={6} pattern="[1-9][0-9]{5}" title="6-digit pincode" />
            <Text label="Official email" name="officialEmail" type="email" defaultValue={e.officialEmail} hint="Some lenders verify employment with it." className="sm:col-span-2" />
          </Fieldset>
        )}

        {emp === "business" && (
          <Fieldset key={emp} icon="Store" title="Your business" sub="As per your latest ITR and GST records.">
            <Text label="Business name" name="businessName" defaultValue={e.businessName} autoComplete="organization" className="sm:col-span-2" />
            <Select label="Nature of business" name="nature" defaultValue={e.nature} options={["Trader", "Manufacturer", "Retailer", "Wholesaler", "Service provider", "Other"]} />
            <Select label="Business constitution" name="constitution" defaultValue={e.constitution} options={["Proprietorship", "Partnership", "LLP", "Private limited", "Public limited"]} />
            <Select label="Years in business" name="businessYears" defaultValue={e.businessYears} options={EXPERIENCE} />
            <Select label="GST registered?" name="gst" defaultValue={e.gst} options={["Yes", "No"]} />
            <Rupees label="Annual turnover" name="turnover" defaultValue={e.turnover} />
            <Rupees label="Annual income as per ITR" name="annualIncome" defaultValue={e.annualIncome} onValue={(n) => setIncome(n / 12)} />
            <Select label="ITR filed for" name="itrYears" defaultValue={e.itrYears} options={["Less than 2 years", "2 years", "3+ years"]} />
            <Text label="Business pincode" name="officePincode" defaultValue={e.officePincode} inputMode="numeric" maxLength={6} pattern="[1-9][0-9]{5}" title="6-digit pincode" />
          </Fieldset>
        )}

        {emp === "professional" && (
          <Fieldset key={emp} icon="Stethoscope" title="Your practice" sub="Doctors, CAs, architects and other registered professionals.">
            <Select label="Profession" name="profession" defaultValue={e.profession} options={["Doctor", "Chartered accountant", "Company secretary", "Architect", "Lawyer", "Engineer / consultant", "Other"]} />
            <Text label="Practice / firm name" name="practiceName" defaultValue={e.practiceName} autoComplete="organization" />
            <Text label="Registration number" name="registration" defaultValue={e.registration} hint="Medical council, ICAI, COA, Bar council…" />
            <Select label="Years of practice" name="businessYears" defaultValue={e.businessYears} options={EXPERIENCE} />
            <Rupees label="Annual income as per ITR" name="annualIncome" defaultValue={e.annualIncome} onValue={(n) => setIncome(n / 12)} />
            <Text label="Practice pincode" name="officePincode" defaultValue={e.officePincode} inputMode="numeric" maxLength={6} pattern="[1-9][0-9]{5}" title="6-digit pincode" />
          </Fieldset>
        )}

        {emp === "freelancer" && (
          <Fieldset key={emp} icon="Laptop" title="Your freelance work" sub="Lenders look for steady income over the last 2 years.">
            <Text label="Type of work" name="workType" defaultValue={e.workType} placeholder="Design, development, delivery partner…" className="sm:col-span-2" />
            <Text label="Main clients or platforms" name="clients" defaultValue={e.clients} className="sm:col-span-2" />
            <Select label="Years freelancing" name="businessYears" defaultValue={e.businessYears} options={EXPERIENCE} />
            <Rupees label="Annual income as per ITR" name="annualIncome" defaultValue={e.annualIncome} onValue={(n) => setIncome(n / 12)} />
          </Fieldset>
        )}

        {emp === "retired" && (
          <Fieldset key={emp} icon="Wallet" title="Your pension" sub="Pensioners usually qualify for shorter tenures.">
            <Text label="Former employer" name="company" defaultValue={e.company} autoComplete="organization" className="sm:col-span-2" />
            <Rupees label="Monthly pension" name="monthlyPension" defaultValue={e.monthlyPension} onValue={setIncome} />
            <Select label="Pension received via" name="salaryMode" defaultValue={e.salaryMode} options={["Bank transfer", "Cheque"]} />
            <Select label="Pension account bank" name="salaryBank" defaultValue={e.salaryBank} options={[...banks, "Other bank"]} />
          </Fieldset>
        )}

        {group && (
          <Fieldset icon="CreditCard" title="Existing loans & credit cards" sub="Lenders count current EMIs against your income.">
            <Rupees label="Total EMIs you pay each month" name="existingEmi" defaultValue={e.existingEmi} onValue={setEmis} hint="Enter 0 if you have no running loans." />
            <Select label="Credit cards you hold" name="creditCards" defaultValue={e.creditCards} options={["None", "1", "2", "3", "4+"]} />
            <Select label="Any missed EMI in the last 2 years?" name="defaults" defaultValue={e.defaults} options={["No", "Yes"]} className="sm:col-span-2" />
          </Fieldset>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button disabled={!emp || saving} className="btn-primary">{saving ? "Saving…" : "Save employment details"}</button>
          {!emp && <span className="text-sm text-muted">Pick an employment type to continue.</span>}
        </div>
      </div>

      {/* Live summary */}
      <aside className="dash-anim relative overflow-hidden rounded-2xl bg-brand-900 p-5 text-white xl:sticky xl:top-24">
        <div className="grain-grid pointer-events-none absolute inset-0 opacity-30" />
        <div className="relative">
          <p className="font-display text-base font-bold">What lenders will see</p>
          <dl className="mt-4 grid gap-3 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-brand-200">Profile</dt><dd className="text-right font-semibold">{info?.label ?? "—"}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-brand-200">Monthly income</dt><dd className="font-semibold tabular-nums">{income ? formatINR(income) : "—"}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-brand-200">Existing EMIs</dt><dd className="font-semibold tabular-nums">{formatINR(emis)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-brand-200">EMI room (50% rule)</dt><dd className="font-semibold tabular-nums">{income ? formatINR(Math.max(0, income * 0.5 - emis)) : "—"}</dd></div>
          </dl>
          <div className="mt-4 rounded-2xl bg-white/10 p-4 ring-1 ring-white/10">
            <p className="text-sm text-brand-100">You could borrow up to</p>
            <p className="mt-1 font-display text-2xl font-bold text-white tabular-nums">{est ? formatShort(est) : "—"}</p>
            <p className="mt-1 text-xs text-brand-200">Home loan estimate at 8.5% for 20 years. Final amount depends on the lender.</p>
          </div>
        </div>
      </aside>
    </form>
  );
}

/* ---------- Page ---------- */

export default function Dashboard() {
  const { user, logout, logoutAll } = useAuth();
  const a = useActivity();
  // Logged in: callback and credit-report requests come from the CRM with their status, and Clear activity leaves them (F10).
  // Guests and the offline demo have no server copy: they keep the browser lists.
  const credit = useMemo(() => (a.requests ? a.requests.filter((r) => r.kind === "credit-report") : a.credit), [a.requests, a.credit]);
  const callbacks = useMemo(() => (a.requests ? a.requests.filter((r) => r.kind === "callback") : a.callbacks), [a.requests, a.callbacks]);
  const [params, setParams] = useSearchParams();
  const tab = TABS.some((t) => t.id === params.get("tab")) ? params.get("tab") : "overview";
  const root = useRef(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);
  const [toast, setToast] = useState(null); // { msg, error }
  const toastTimer = useRef();
  const [profileError, setProfileError] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const feed = useMemo(() => {
    const ev = [
      ...a.searches.map((s) => ({ ts: s.ts, icon: "Search", text: `Searched ${loanById(s.type).label.toLowerCase()} of ${formatShort(s.amount)}`, to: `/offers${s.query}` })),
      ...a.saved.map((s) => ({ ts: s.ts, icon: "Heart", text: `Saved ${s.name} · ${s.rate.toFixed(2)}%`, to: `/lenders/${s.lenderId}` })),
      ...a.applications.map((s) => ({ ts: s.ts, icon: "FileText", text: `Applied to ${s.name} for ${loanById(s.type).label.toLowerCase()}`, to: "/dashboard?tab=applications" })),
      ...a.compares.map((s) => ({ ts: s.ts, icon: "Scale", text: `Compared ${s.names.join(", ")}` })),
      ...credit.map((s) => ({ ts: s.ts, icon: "Gauge", text: "Requested free credit report" })),
      ...callbacks.map((s) => ({ ts: s.ts, icon: "PhoneCall", text: "Requested an advisor callback" })),
    ];
    return ev.sort((x, y) => y.ts - x.ts);
  }, [a, credit, callbacks]);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from(".dash-anim", { y: 20, autoAlpha: 0, duration: 0.6, stagger: 0.04, ease: "expo.out", clearProps: "all" });
      });
      return () => mm.revert();
    },
    { scope: root, dependencies: [tab], revertOnUpdate: true }
  );

  if (!user) return <Navigate to={`/login?next=${encodeURIComponent("/dashboard")}`} replace />;

  const p = a.profile;
  const fullName = user.name || ""; // the account name: CRM staff own it (B-4)
  const initials = fullName.split(" ").filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  const emp = empById(p.emp);
  const e = p.employment ?? {};
  const income = monthlyIncome(e);
  const rates = a.searches.map((s) => s.bestRate).filter(Number.isFinite);
  const bestRate = rates.length ? Math.min(...rates) : null;
  const last = a.searches[0];
  const emis = Number(e.existingEmi) || 0;
  const room = Math.max(0, income * 0.5 - emis);
  const capacity = BORROW_TYPES.map((id) => {
    const t = loanById(id);
    const n = t.defaultTenure * 12, r = t.from / 1200, f = Math.pow(1 + r, n);
    return { t, amount: Math.min((room * (f - 1)) / (r * f), t.max) };
  });
  const maxCap = Math.max(0, ...capacity.map((c) => c.amount));
  const homeCap = capacity[0].amount;

  const next =
    !p.emp || !income
      ? { icon: "Briefcase", title: "Add your employment details", text: "Unlock your borrowing estimate and offers that fit your profile — takes about a minute.", cta: "Add details", onClick: () => go("employment") }
      : !a.searches.length
        ? { icon: "Search", title: "Run your first loan search", text: `You could borrow up to ${formatShort(homeCap)} for a home loan. See which lenders agree.`, cta: "Search loans", to: `/search?type=home&emp=${p.emp}` }
        : a.saved.length && !a.applications.length
          ? { icon: "FileText", title: `Ready to apply to ${a.saved[0].name}?`, text: `${loanById(a.saved[0].type).label} at ${a.saved[0].rate.toFixed(2)}% · EMI ${formatINR(a.saved[0].emi)} — your top saved offer.`, cta: "View offer", to: `/offers${a.saved[0].query}` }
          : !a.applications.length && last
            ? { icon: "RotateCcw", title: "Pick up where you left off", text: `${loanById(last.type).label} · ${formatShort(last.amount)} for ${last.tenure} yrs — ${last.count} offers, best ${pct(last.bestRate)}.`, cta: "View offers", to: `/offers${last.query}` }
            : !credit.length
              ? { icon: "Gauge", title: "Check your credit score — free", text: "A score of 750+ usually unlocks the lowest rates. No impact on your score.", cta: "Check score", to: "/credit-score" }
              : { icon: "Headphones", title: "Talk to a loan advisor", text: "Get help comparing offers and preparing your documents.", cta: "Request a callback", to: "/support" };

  const checks = [fullName, p.phone || user.phone, p.email || user.email, p.dob, p.city, p.pincode, p.emp, income];
  const complete = Math.round((checks.filter(Boolean).length / checks.length) * 100);
  const first = fullName.split(" ")[0];

  const go = (id) => setParams(id === "overview" ? {} : { tab: id });
  const flash = (msg, error = false) => {
    clearTimeout(toastTimer.current);
    setToast({ msg, error });
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  };

  return (
    <div ref={root} className="min-h-dvh bg-gradient-to-b from-brand-50 to-paper pb-24">
      <div className="container-x pt-6 sm:pt-8">
        {/* Header */}
        <header className="dash-anim relative overflow-hidden rounded-3xl border border-line bg-white p-4 shadow-[0_24px_50px_-36px_rgb(36_16_82/0.4)] sm:p-5">
          <div aria-hidden="true" className="pointer-events-none absolute -top-24 -left-24 size-64 rounded-full bg-brand-100/70 blur-3xl" />
          <div className="relative flex flex-wrap items-center justify-between gap-x-8 gap-y-6">
            {/* Identity */}
            <div className="flex min-w-0 items-center gap-4">
              <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 to-brand-800 font-display text-xl font-bold text-white shadow-[0_14px_28px_-14px_rgb(70_32_141/0.9)]">
                {initials || <Icon name="UserRound" size={28} />}
              </span>
              <div className="min-w-0">
                <h1 className="text-2xl font-bold sm:text-3xl">Hi {first || "there"}</h1>
                <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted" aria-label="Account details">
                  <li className="inline-flex items-center gap-1.5 [overflow-wrap:anywhere]"><Icon name={user.phone ? "Phone" : "Mail"} size={14} className="shrink-0 text-brand-500" />{contactLabel(user)}</li>
                  {emp && <li className="inline-flex items-center gap-1.5"><Icon name={emp.icon} size={14} className="text-brand-500" />{emp.label}</li>}
                  {user.since && <li className="inline-flex items-center gap-1.5"><Icon name="CalendarDays" size={14} className="text-brand-500" />Member since {dateFmt.format(user.since)}</li>}
                </ul>
              </div>
            </div>

            <div className="flex w-full flex-wrap items-center gap-x-6 gap-y-4 sm:w-auto">
              {/* Completion ring */}
              <div className="flex items-center gap-3">
                <span className="relative grid size-12 shrink-0 place-items-center" role="progressbar" aria-valuenow={complete} aria-valuemin={0} aria-valuemax={100} aria-label="Profile completion">
                  <svg viewBox="0 0 64 64" className="absolute inset-0 -rotate-90" aria-hidden="true">
                    <circle cx="32" cy="32" r="27" fill="none" strokeWidth="6" className="stroke-brand-100" />
                    <circle
                      cx="32" cy="32" r="27" fill="none" strokeWidth="6" strokeLinecap="round"
                      className="stroke-brand-600 transition-[stroke-dashoffset] duration-1000 ease-out-expo"
                      strokeDasharray={2 * Math.PI * 27}
                      strokeDashoffset={2 * Math.PI * 27 * (1 - complete / 100)}
                    />
                  </svg>
                  {complete === 100
                    ? <Icon name="Check" size={22} strokeWidth={3} className="text-brand-700" />
                    : <span className="font-display text-sm font-bold tabular-nums">{complete}%</span>}
                </span>
                <div className="leading-tight">
                  <p className="text-sm font-semibold">{complete === 100 ? "Profile complete" : "Profile"}</p>
                  {complete < 100 ? (
                    <button onClick={() => go(p.emp && income ? "profile" : "employment")} className="mt-0.5 inline-flex min-h-8 items-center gap-1 text-sm font-semibold text-brand-700 hover:underline">
                      Finish profile <Icon name="ArrowRight" size={14} />
                    </button>
                  ) : (
                    <p className="mt-0.5 text-xs text-muted">Ready for faster applications</p>
                  )}
                </div>
              </div>

              <span aria-hidden="true" className="hidden h-12 w-px bg-line sm:block" />

              <div className="flex flex-1 gap-2 sm:flex-none">
                <Link to="/search" className="btn-primary min-h-10 flex-1 px-5 text-sm sm:flex-none"><Icon name="Search" size={16} /> New search</Link>
                <Link to="/credit-score" className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-xl px-5 text-sm font-semibold text-brand-700 ring-1 ring-brand-200 transition-colors hover:bg-brand-50 sm:flex-none"><Icon name="Gauge" size={16} /> Credit score</Link>
              </div>
            </div>
          </div>
        </header>

        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[230px_1fr]">
          {/* Nav */}
          <nav aria-label="Dashboard sections" className="lg:sticky lg:top-24 lg:self-start">
            <ul className="no-scrollbar flex gap-1 overflow-x-auto rounded-2xl border border-line bg-white p-1.5 lg:grid">
              {TABS.map((t) => {
                const count = { applications: a.applications.length, saved: a.saved.length, searches: a.searches.length }[t.id];
                const dot = t.id === "employment" && !p.emp;
                return (
                  <li key={t.id} className="shrink-0">
                    <button onClick={() => go(t.id)} aria-current={tab === t.id ? "page" : undefined} className={`flex min-h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-sm font-medium transition-colors ${tab === t.id ? "bg-brand-700 text-white" : "hover:bg-brand-50"}`}>
                      <Icon name={t.icon} size={18} />
                      <span className="flex-1 whitespace-nowrap">{t.label}</span>
                      {count > 0 && <span className={`rounded-full px-2 text-xs tabular-nums ${tab === t.id ? "bg-white/20" : "bg-brand-50 text-brand-700"}`}>{count}</span>}
                      {dot && <span className="size-2.5 rounded-full bg-brand-600 ring-4 ring-brand-100" aria-label="needs details" />}
                    </button>
                  </li>
                );
              })}
            </ul>
            <button onClick={logout} className="mt-3 hidden min-h-10 w-full items-center gap-3 rounded-xl px-4 text-sm font-medium text-muted hover:bg-white hover:text-ink lg:flex">
              <Icon name="LogOut" size={18} /> Log out
            </button>
          </nav>

          <div className="min-w-0">
            {a.status === "loading" && <p role="status" className="mb-4 rounded-xl bg-brand-50 px-3 py-2 text-sm text-brand-800 ring-1 ring-brand-100">Loading your activity…</p>}
            {a.status === "error" && (
              <p role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200">
                <Icon name="TriangleAlert" size={16} className="shrink-0" /> We couldn’t load your searches and saved offers: {a.error}
                <button onClick={reloadActivity} className="ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-white px-3 font-semibold text-red-700 ring-1 ring-red-200"><Icon name="RotateCcw" size={14} /> Try again</button>
              </p>
            )}
            {tab === "overview" && (
              <div className="grid gap-5">
                {/* Next best step — changes with what the user has done so far */}
                <div className="dash-anim relative flex flex-wrap items-center gap-4 overflow-hidden rounded-2xl border border-brand-200 bg-white p-4 sm:flex-nowrap sm:p-5">
                  <span aria-hidden="true" className="pointer-events-none absolute -top-16 -left-16 size-48 rounded-full bg-brand-100 blur-2xl" />
                  <span className="relative grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 to-brand-800 text-white shadow-[0_12px_24px_-12px_rgb(70_32_141/0.8)]">
                    <Icon name={next.icon} size={24} />
                  </span>
                  <div className="relative min-w-0 flex-1 leading-tight">
                    <p className="text-xs font-semibold text-brand-600">Your next step</p>
                    <p className="mt-1 font-display text-lg font-bold">{next.title}</p>
                    <p className="mt-1 text-sm text-muted">{next.text}</p>
                  </div>
                  {next.to ? (
                    <Link to={next.to} className="btn-primary relative min-h-10 w-full shrink-0 text-sm sm:w-auto">{next.cta} <Icon name="ArrowRight" size={16} /></Link>
                  ) : (
                    <button onClick={next.onClick} className="btn-primary relative min-h-10 w-full shrink-0 text-sm sm:w-auto">{next.cta} <Icon name="ArrowRight" size={16} /></button>
                  )}
                </div>

                {/* Stats strip */}
                <dl className="dash-anim grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-4">
                  {[
                    ["FileText", "Applications", a.applications.length, "applications"],
                    ["Heart", "Saved offers", a.saved.length, "saved"],
                    ["History", "Searches", a.searches.length, "searches"],
                    ["Percent", "Best rate seen", pct(bestRate), null],
                  ].map(([icon, label, value, to]) => (
                    <div key={label} className="bg-white p-4">
                      <dt className="flex items-center gap-1.5 text-sm text-muted"><Icon name={icon} size={15} className="text-brand-500" />{label}</dt>
                      <dd className="mt-1 font-display text-2xl font-bold tabular-nums">
                        {to ? <button onClick={() => go(to)} className="rounded-lg hover:text-brand-700">{value}</button> : value}
                      </dd>
                    </div>
                  ))}
                </dl>

                {/* What you could borrow */}
                <section className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5" aria-labelledby="borrow-title">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 id="borrow-title" className="text-lg font-bold">What you could borrow</h2>
                      <p className="mt-1 text-sm text-muted">Estimated from your income, keeping all EMIs within 50% of it — the rule most lenders use.</p>
                    </div>
                    <button onClick={() => go("employment")} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-brand-700 hover:bg-brand-50"><Icon name="Pencil" size={14} /> {income ? "Update income" : "Add income"}</button>
                  </div>

                  {income ? (
                    <div className="mt-5 grid gap-8 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
                      {/* Income split */}
                      <div>
                        <p className="text-sm text-muted">Monthly income</p>
                        <p className="font-display text-3xl font-bold tabular-nums">{formatINR(income)}</p>
                        <div className="mt-4 flex h-4 overflow-hidden rounded-full bg-brand-100" role="img" aria-label={`Existing EMIs ${formatINR(emis)}, free EMI room ${formatINR(room)}, rest of income ${formatINR(income - emis - room)}`}>
                          <span className="h-full bg-brand-900 transition-[width] duration-700" style={{ width: `${Math.min(100, (emis / income) * 100)}%` }} />
                          <span className="h-full bg-brand-500 transition-[width] duration-700" style={{ width: `${(room / income) * 100}%` }} />
                        </div>
                        <dl className="mt-4 grid gap-2.5 text-sm">
                          {[
                            ["bg-brand-900", "Existing EMIs", emis],
                            ["bg-brand-500", "Free for a new EMI", room],
                            ["bg-brand-100", "Kept for living costs", Math.max(0, income - emis - room)],
                          ].map(([dot, label, v]) => (
                            <div key={label} className="flex items-center gap-2.5">
                              <span className={`size-3 shrink-0 rounded-sm ${dot}`} />
                              <dt className="flex-1 text-muted">{label}</dt>
                              <dd className="font-semibold tabular-nums">{formatINR(v)}</dd>
                            </div>
                          ))}
                        </dl>
                        <dl className="mt-4 grid grid-cols-2 gap-3 border-t border-line pt-4 text-sm">
                          <div><dt className="text-xs text-muted">Profile</dt><dd className="font-semibold">{emp?.label ?? "—"}</dd></div>
                          <div><dt className="text-xs text-muted">{e.businessName || e.practiceName ? "Business" : "Employer"}</dt><dd className="font-semibold">{e.company || e.businessName || e.practiceName || "—"}</dd></div>
                        </dl>
                      </div>

                      {/* Per-loan estimates */}
                      <ul className="grid content-start gap-1">
                        {capacity.map(({ t, amount }) => (
                          <li key={t.id}>
                            <Link
                              to={`/search?${new URLSearchParams({ type: t.id, ...(p.emp && { emp: p.emp }), ...(amount >= t.min && { amount: String(Math.round(amount / 1e4) * 1e4) }) })}`}
                              className="group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 rounded-2xl p-3 transition-colors hover:bg-brand-50"
                            >
                              <span className="row-span-2 grid size-10 place-items-center rounded-xl bg-brand-50 text-brand-700 transition-colors group-hover:bg-brand-700 group-hover:text-white"><Icon name={t.icon} size={18} /></span>
                              <span className="text-sm font-semibold">{t.label} <span className="font-normal text-muted">· from {t.from}% · {t.defaultTenure} yrs</span></span>
                              <span className="row-span-2 text-right font-display text-base font-bold tabular-nums">{amount >= t.min ? formatShort(amount) : "—"}</span>
                              <span className="h-1.5 overflow-hidden rounded-full bg-brand-100">
                                <span className="block h-full rounded-full bg-gradient-to-r from-brand-400 to-brand-700 transition-[width] duration-700" style={{ width: `${maxCap ? (amount / maxCap) * 100 : 0}%` }} />
                              </span>
                            </Link>
                          </li>
                        ))}
                        <li className="px-3 pt-2 text-xs text-muted">Tap a loan to search with this amount pre-filled. Final amounts depend on the lender and your credit score.</li>
                      </ul>
                    </div>
                  ) : (
                    <div className="mt-5 grid items-center gap-5 rounded-2xl bg-brand-50 p-5 sm:grid-cols-[1fr_auto]">
                      <div>
                        <p className="font-display text-base font-bold">See your borrowing power in seconds</p>
                        <p className="mt-1 text-sm text-muted">Add your employment and income once — we’ll estimate how much you can borrow for every loan type.</p>
                      </div>
                      <button onClick={() => go("employment")} className="btn-primary min-h-10 text-sm">Add employment details</button>
                    </div>
                  )}
                </section>

                <div className="grid gap-5 xl:grid-cols-[1.3fr_1fr]">
                  <section className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
                    <div className="flex items-center justify-between">
                      <h2 className="text-lg font-bold">Latest application</h2>
                      {a.applications.length > 1 && <button onClick={() => go("applications")} className="text-sm font-semibold text-brand-700">View all</button>}
                    </div>
                    {a.applications[0] ? (
                      <ul className="mt-4"><ApplicationCard a={a.applications[0]} /></ul>
                    ) : (
                      <p className="mt-3 text-muted">No applications yet. Tap <strong>Apply Now</strong> on any offer to start one.</p>
                    )}
                  </section>

                  <section className="dash-anim rounded-2xl border border-line bg-white p-4 sm:p-5">
                    <h2 className="text-lg font-bold">Recent activity</h2>
                    {feed.length ? (
                      <ol className="relative mt-4 grid gap-4 before:absolute before:top-2 before:bottom-2 before:left-[17px] before:w-px before:bg-line">
                        {feed.slice(0, 7).map((ev, i) => {
                          const inner = (
                            <>
                              <span className="relative z-10 grid size-9 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-700 ring-4 ring-white"><Icon name={ev.icon} size={16} /></span>
                              <span className="min-w-0 leading-tight">
                                <span className="block text-sm font-medium">{ev.text}</span>
                                <span className="text-xs text-muted">{ago(ev.ts)}</span>
                              </span>
                            </>
                          );
                          return <li key={i}>{ev.to ? <Link to={ev.to} className="flex items-center gap-3 hover:text-brand-700">{inner}</Link> : <div className="flex items-center gap-3">{inner}</div>}</li>;
                        })}
                      </ol>
                    ) : (
                      <p className="mt-3 text-muted">Your activity will appear here.</p>
                    )}
                  </section>
                </div>

                {/* Quick actions */}
                <nav aria-label="Quick actions" className="dash-anim grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {[
                    ["Calculator", "EMI calculator", "/emi-calculator"],
                    ["Gauge", "Free credit score", "/credit-score"],
                    ["Landmark", "All lenders", "/lenders"],
                    ["Headphones", "Talk to an advisor", "/support"],
                  ].map(([icon, label, to]) => (
                    <Link key={to} to={to} className="group flex min-h-14 items-center gap-3 rounded-2xl bg-white px-4 text-sm font-semibold ring-1 ring-line transition-colors hover:ring-brand-300">
                      <Icon name={icon} size={18} className="text-brand-700" />
                      <span className="flex-1">{label}</span>
                      <Icon name="ArrowUpRight" size={16} className="text-muted transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand-700" />
                    </Link>
                  ))}
                </nav>
              </div>
            )}

            {tab === "applications" && (
              <div>
                <SectionTitle title="Applications" sub="Track every loan you’ve applied for." />
                {a.applications.length ? (
                  <ul className="mt-4 grid gap-4">{a.applications.map((x) => <ApplicationCard key={x.ref} a={x} />)}</ul>
                ) : (
                  <div className="mt-4"><Empty icon="FileText" title="No applications yet" text="Find an offer you like and tap Apply Now — you can track it here." to="/search" cta="Search Loan" /></div>
                )}
              </div>
            )}

            {tab === "documents" && (
              <div className="grid gap-4">
                <SectionTitle title="Documents" sub="Upload once — your advisor uses them for every application." />
                <DocumentsForm
                  group={emp?.group}
                  loan={loanById(params.get("loan") ?? a.applications[0]?.type ?? a.searches[0]?.type).id}
                  onLoan={(loan) => setParams({ tab: "documents", loan }, { replace: true })}
                  onSaved={flash}
                />
              </div>
            )}

            {tab === "saved" && (
              <div>
                <SectionTitle title="Saved offers" sub="Your shortlist across every search." />
                {a.saved.length ? (
                  <ul className="mt-4 grid gap-3">
                    {a.saved.map((s) => (
                      <li key={s.key} className="dash-anim grid gap-4 rounded-2xl border border-line bg-white p-4 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.6fr)_auto] md:items-center">
                        <Link to={`/lenders/${s.lenderId}`} className="flex items-center gap-3">
                          <span className="grid h-12 w-16 shrink-0 place-items-center rounded-xl bg-white p-1 ring-1 ring-line"><LenderLogo logo={s.logo} name={s.name} className="max-h-full max-w-full object-contain" /></span>
                          <span className="leading-tight"><span className="block font-bold">{s.name}</span><span className="text-sm text-muted">{loanById(s.type).label} · saved {ago(s.ts)}</span></span>
                        </Link>
                        <dl className="grid grid-cols-3 gap-2 text-sm">
                          <div><dt className="text-xs text-muted">Amount</dt><dd className="font-semibold tabular-nums">{formatShort(s.amount)}</dd></div>
                          <div><dt className="text-xs text-muted">Rate</dt><dd className="font-semibold text-brand-700 tabular-nums">{s.rate.toFixed(2)}%</dd></div>
                          <div><dt className="text-xs text-muted">EMI</dt><dd className="font-semibold tabular-nums">{formatINR(s.emi)}</dd></div>
                        </dl>
                        <div className="flex items-center gap-2">
                          <Link to={`/offers${s.query}`} className="btn-primary min-h-10 flex-1 px-4 text-sm md:flex-none">View offer</Link>
                          <button onClick={() => toggleSaved(s)} className="grid size-10 place-items-center rounded-full text-brand-600 hover:bg-brand-50" aria-label={`Remove ${s.name} from saved`}>
                            <Icon name="Heart" size={18} fill="currentColor" />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="mt-4"><Empty icon="Heart" title="Nothing saved yet" text="Tap Save on any offer to shortlist it here." to="/search" cta="Browse offers" /></div>
                )}
              </div>
            )}

            {tab === "searches" && (
              <div>
                <SectionTitle title="Search history" sub="Run any past search again in one tap." />
                {a.searches.length ? (
                  <ul className="mt-4 grid gap-3">
                    {a.searches.map((s) => {
                      const t = loanById(s.type);
                      return (
                        <li key={s.query} className="dash-anim flex flex-wrap items-center gap-4 rounded-2xl border border-line bg-white p-4">
                          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700"><Icon name={t.icon} size={20} /></span>
                          <div className="min-w-0 flex-1 leading-tight">
                            <p className="font-semibold">{t.label} · {formatShort(s.amount)} · {s.tenure} yrs</p>
                            <p className="text-sm text-muted">{empById(s.emp)?.label} · {s.pincode} · {s.count} offers · best {pct(s.bestRate)} · {ago(s.ts)}</p>
                          </div>
                          <div className="flex gap-1">
                            <Link to={`/offers${s.query}`} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-brand-700 hover:bg-brand-50"><Icon name="RotateCcw" size={16} /> Run again</Link>
                            <button onClick={() => removeSearch(s.query)} className="grid size-10 place-items-center rounded-xl text-muted hover:bg-red-50 hover:text-red-700" aria-label="Delete this search"><Icon name="Trash2" size={16} /></button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="mt-4"><Empty icon="History" title="No searches yet" text="Every loan search you run is saved here so you can come back to it." to="/search" cta="Search Loan" /></div>
                )}
              </div>
            )}

            {tab === "requests" && (
              <div className="grid gap-5">
                <SectionTitle title="Requests" sub="Credit reports, callbacks and comparisons." />
                <div className="grid gap-4 md:grid-cols-2">
                  <RequestCard
                    icon="Gauge" tone="bg-gradient-to-br from-brand-500 to-brand-800" title="Credit reports"
                    sub="Free report — checking it never lowers your score."
                    list={credit} label={(r) => `Credit report for ${r.name}`} to="/credit-score" cta="Get free credit report"
                  />
                  <RequestCard
                    icon="PhoneCall" tone="bg-gradient-to-br from-flame-500 to-sun-400" title="Advisor callbacks"
                    sub="A loan advisor calls you back — free of charge."
                    list={callbacks} label={(r) => `Callback for ${r.name}`} to="/support" cta="Request a callback"
                  />
                </div>
                <Comparisons list={a.compares} />
              </div>
            )}

            {tab === "employment" && (
              <div className="grid gap-4">
                <SectionTitle title="Employment details" sub="The same details banks ask for — fill them once, use them for every application." />
                <EmploymentForm key={JSON.stringify(p.employment ?? {}) + (p.emp ?? "")} profile={p} onSaved={flash} />
              </div>
            )}

            {tab === "profile" && (
              <div className="grid gap-4">
                <SectionTitle title="Personal details" sub="Used to pre-fill applications. Never shared without your consent." />
                <form
                  key={JSON.stringify(p) + fullName}
                  onSubmit={async (ev) => {
                    ev.preventDefault();
                    const f = Object.fromEntries([...new FormData(ev.currentTarget)].map(([k, v]) => [k, String(v).trim()]));
                    // Only what was edited: an untouched blank field must not wipe details saved on another device or by the CRM.
                    const changed = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== String(p[k] ?? "")));
                    for (const [k, v] of Object.entries(changed)) {
                      if (!v || !PROFILE_RULES[k]) continue;
                      const r = PROFILE_RULES[k].safeParse(v);
                      if (!r.success) return setProfileError(r.error.issues[0].message);
                      changed[k] = r.data; // normalised the way the server stores it (upper-case PAN, lower-case email)
                    }
                    setProfileError("");
                    if (!Object.keys(changed).length) return flash("Personal details saved");
                    setSavingProfile(true);
                    try {
                      await saveProfile(changed);
                      flash("Personal details saved");
                    } catch (err) {
                      setProfileError(err.message);
                    } finally {
                      setSavingProfile(false);
                    }
                  }}
                  className="grid gap-4"
                >
                  <Fieldset icon="UserRound" title="About you" sub="As on your PAN card.">
                    <Text label="Full name" defaultValue={fullName} readOnly hint="To correct your name, contact your loan advisor." className="sm:col-span-2 [&_input]:bg-paper [&_input]:text-muted" />
                    <Text label="Date of birth" name="dob" type="date" defaultValue={p.dob} autoComplete="bday" max={new Date().toISOString().slice(0, 10)} />
                    <Select label="Gender" name="gender" defaultValue={p.gender} options={["Female", "Male", "Other", "Prefer not to say"]} />
                    <Select label="Marital status" name="marital" defaultValue={p.marital} options={["Single", "Married", "Divorced", "Widowed"]} />
                    <Text label="PAN" name="pan" defaultValue={p.pan} autoCapitalize="characters" maxLength={10} pattern="[A-Za-z]{5}[0-9]{4}[A-Za-z]" title="10-character PAN, like ABCDE1234F" placeholder="ABCDE1234F" hint="Optional — speeds up credit checks." />
                  </Fieldset>

                  <Fieldset icon="Phone" title="Contact" sub="Where lenders and advisors reach you.">
                    {user.phone ? (
                      <Text label="Mobile (verified)" defaultValue={`+91 ${user.phone}`} readOnly className="[&_input]:bg-paper [&_input]:text-muted" />
                    ) : (
                      <Text label="Mobile number" name="phone" type="tel" inputMode="numeric" defaultValue={p.phone} maxLength={10} pattern="[6-9][0-9]{9}" title="10-digit mobile number" autoComplete="tel-national" />
                    )}
                    {user.email ? (
                      <Text label="Email (verified)" defaultValue={user.email} readOnly className="[&_input]:bg-paper [&_input]:text-muted" />
                    ) : (
                      <Text label="Email" name="email" type="email" defaultValue={p.email} autoComplete="email" />
                    )}
                    {/* No preference shows "Select": WhatsApp consent is saved only when the customer picks Yes or No (F9). */}
                    <Select label="Get updates on WhatsApp" name="whatsappPref" defaultValue={p.whatsappPref ?? ""} options={["Yes", "No"]} />
                  </Fieldset>

                  <Fieldset icon="House" title="Where you live" sub="Lenders serve specific cities and pincodes.">
                    <Text label="Current address" name="address" defaultValue={p.address} autoComplete="street-address" className="sm:col-span-2" />
                    <Text label="City" name="city" defaultValue={p.city} autoComplete="address-level2" />
                    <Text label="Pincode" name="pincode" defaultValue={p.pincode} inputMode="numeric" maxLength={6} pattern="[1-9][0-9]{5}" title="6-digit pincode" autoComplete="postal-code" />
                    <Select label="Residence type" name="residence" defaultValue={p.residence} options={["Owned by self / spouse", "Owned by parents", "Rented", "Company provided", "PG / hostel"]} />
                    <Select label="Living here for" name="residenceYears" defaultValue={p.residenceYears} options={["Less than 1 year", "1–3 years", "3–5 years", "5+ years"]} />
                  </Fieldset>

                  {profileError && (
                    <p role="alert" className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200">
                      <Icon name="TriangleAlert" size={16} className="shrink-0" /> {profileError}
                    </p>
                  )}
                  <div><button className="btn-primary" disabled={savingProfile}>{savingProfile ? "Saving…" : "Save personal details"}</button></div>
                </form>

                <div className="dash-anim rounded-2xl border border-red-200 bg-white p-5">
                  <h3 className="font-bold">Privacy</h3>
                  <p className="mt-1 text-sm text-muted">Clear your searches, saved offers and comparisons from your account on all devices. Your loan requests, applications, personal details and documents aren’t affected.</p>
                  {confirmClear ? (
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">Clear all activity?</span>
                      <button onClick={() => { clearActivity(); setConfirmClear(false); }} className="inline-flex min-h-10 items-center rounded-xl bg-red-700 px-4 text-sm font-semibold text-white">Yes, clear</button>
                      <button onClick={() => setConfirmClear(false)} className="inline-flex min-h-10 items-center rounded-xl border border-line px-4 text-sm font-semibold">Cancel</button>
                    </div>
                  ) : (
                    <button onClick={() => setConfirmClear(true)} className="mt-4 inline-flex min-h-10 items-center gap-2 rounded-xl border border-red-200 px-4 text-sm font-semibold text-red-700 hover:bg-red-50"><Icon name="Trash2" size={16} /> Clear activity</button>
                  )}
                </div>

                <div className="dash-anim rounded-2xl border border-line bg-white p-5">
                  <h3 className="font-bold">Devices</h3>
                  <p className="mt-1 text-sm text-muted">Lost a phone, or used a shared computer? Log out everywhere you’re signed in, including this device. You’ll be logged out automatically after 7 days without use.</p>
                  {confirmLogoutAll ? (
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">Log out of all devices?</span>
                      <button onClick={() => logoutAll().catch((err) => { setConfirmLogoutAll(false); flash(err.message, true); })} className="inline-flex min-h-10 items-center rounded-xl bg-red-700 px-4 text-sm font-semibold text-white">Yes, log out everywhere</button>
                      <button onClick={() => setConfirmLogoutAll(false)} className="inline-flex min-h-10 items-center rounded-xl border border-line px-4 text-sm font-semibold">Cancel</button>
                    </div>
                  ) : (
                    <button onClick={() => setConfirmLogoutAll(true)} className="mt-4 inline-flex min-h-10 items-center gap-2 rounded-xl border border-line px-4 text-sm font-semibold hover:bg-brand-50"><Icon name="LogOut" size={16} /> Log out of all devices</button>
                  )}
                </div>
                <button onClick={logout} className="inline-flex min-h-10 items-center gap-2 justify-self-start rounded-xl px-2 font-medium text-muted hover:text-ink lg:hidden"><Icon name="LogOut" size={18} /> Log out</button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div role="status" aria-live="polite" className={`fixed bottom-6 left-1/2 z-50 inline-flex -translate-x-1/2 items-center gap-2 rounded-full bg-ink px-5 py-3 text-sm font-medium text-white shadow-xl transition-[opacity,transform] duration-300 ${toast ? "opacity-100" : "pointer-events-none translate-y-4 opacity-0"}`}>
        {toast && <Icon name={toast.error ? "TriangleAlert" : "CircleCheck"} size={16} className={toast.error ? "text-amber-400" : "text-green-400"} />} {toast?.msg}
      </div>
    </div>
  );
}
