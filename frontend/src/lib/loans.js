// Loan products and employment types used by the search flow (constants), and the lender catalogue, which comes from the
// API: the shared `lenders` table CRM staff manage (I1). The loan types' "from" rates are indicative sample figures.
import { useEffect, useState } from "react";
import { api } from "./api";

const L = 1e5;
const CR = 1e7;

export const LOAN_TYPES = [
  { id: "home", label: "Home Loan", short: "Home", icon: "House", from: 7.35, tagline: "Buy, build or renovate your home", amounts: [10 * L, 25 * L, 35 * L, 50 * L, 75 * L, 1 * CR, 2 * CR], defaultAmount: 35 * L, tenures: [5, 10, 15, 20, 25, 30], defaultTenure: 20, min: 5 * L, max: 10 * CR },
  { id: "lap", label: "Loan Against Property", short: "Against Property", icon: "Building2", from: 9.2, tagline: "Unlock the value of property you own", amounts: [10 * L, 25 * L, 50 * L, 1 * CR, 2 * CR], defaultAmount: 25 * L, tenures: [5, 10, 15], defaultTenure: 10, min: 5 * L, max: 10 * CR },
  { id: "personal", label: "Personal Loan", short: "Personal", icon: "User", from: 10.15, tagline: "Instant funds, no collateral", amounts: [1 * L, 3 * L, 5 * L, 10 * L, 25 * L], defaultAmount: 5 * L, tenures: [1, 2, 3, 4, 5], defaultTenure: 3, min: 50_000, max: 40 * L },
  { id: "education", label: "Education Loan", short: "Education", icon: "GraduationCap", from: 8.15, tagline: "Study in India or abroad", amounts: [5 * L, 10 * L, 20 * L, 40 * L, 75 * L], defaultAmount: 20 * L, tenures: [5, 7, 10, 15], defaultTenure: 10, min: 1 * L, max: 1.5 * CR },
  { id: "gold", label: "Gold Loan", short: "Gold", icon: "Coins", from: 8.75, tagline: "Funds against your gold in minutes", amounts: [50_000, 1 * L, 3 * L, 5 * L, 10 * L], defaultAmount: 1 * L, tenures: [1, 2, 3], defaultTenure: 1, min: 10_000, max: 1 * CR },
  { id: "business", label: "Business Loan", short: "Business", icon: "Briefcase", from: 10.4, tagline: "Working capital & expansion", amounts: [5 * L, 10 * L, 25 * L, 50 * L, 1 * CR], defaultAmount: 10 * L, tenures: [1, 2, 3, 4, 5], defaultTenure: 3, min: 1 * L, max: 5 * CR },
  { id: "car", label: "Car Loan", short: "Car", icon: "Car", from: 8.7, tagline: "New or used — drive home sooner", amounts: [3 * L, 5 * L, 8 * L, 12 * L, 20 * L], defaultAmount: 8 * L, tenures: [1, 3, 5, 7], defaultTenure: 5, min: 1 * L, max: 1 * CR },
];

export const loanById = (id) => LOAN_TYPES.find((t) => t.id === id) ?? LOAN_TYPES[0];

// `group` maps each profile to the eligibility / document checklist lenders use.
export const EMPLOYMENT = [
  { id: "salaried", group: "salaried", label: "Salaried", desc: "Fixed monthly salary from a private company or MNC", icon: "Briefcase", incomeLabel: "Net annual income (take-home)", docs: ["Last 3 months’ salary slips", "Form 16", "6 months’ bank statement"] },
  { id: "govt", group: "salaried", label: "Government / PSU employee", desc: "Central, state, defence, PSU or public bank job", icon: "Landmark", incomeLabel: "Net annual income (take-home)", docs: ["Salary slips", "Employee ID card", "6 months’ bank statement"] },
  { id: "business", group: "self", label: "Self-employed business", desc: "I run my own business, shop or trading firm", icon: "Store", incomeLabel: "Annual income (as per latest ITR)", docs: ["2 years’ ITR", "GST returns", "12 months’ bank statement"] },
  { id: "professional", group: "self", label: "Self-employed professional", desc: "Doctor, CA, architect, lawyer, consultant…", icon: "Stethoscope", incomeLabel: "Annual professional income (as per ITR)", docs: ["2 years’ ITR", "Degree / registration certificate", "12 months’ bank statement"] },
  { id: "freelancer", group: "self", label: "Freelancer / gig worker", desc: "Contract, freelance or platform-based income", icon: "Laptop", incomeLabel: "Annual income (as per latest ITR)", docs: ["2 years’ ITR", "Contracts or invoices", "12 months’ bank statement"] },
  { id: "retired", group: "salaried", label: "Retired / pensioner", desc: "Regular pension from a former employer", icon: "Wallet", incomeLabel: "Annual pension income", docs: ["Pension slips / PPO", "6 months’ bank statement", "Age proof"] },
];
export const empById = (id) => EMPLOYMENT.find((e) => e.id === id);

export const LENDER_KINDS = [
  { id: "PVT Bank", long: "Private sector bank" },
  { id: "PSU Bank", long: "Public sector bank" },
  { id: "HFC", long: "Housing finance company" },
  { id: "NBFC", long: "Non-banking financial company" },
];
export const kindLabel = (k) => LENDER_KINDS.find((x) => x.id === k)?.long ?? k;

export const ELIGIBILITY = {
  salaried: ["Age 21–60 years", "At least 1 year of total work experience", "Net monthly income from ₹25,000 (varies by city & product)", "CIBIL score of 700+ preferred"],
  self: ["Age 25–65 years", "Business or practice running for 2+ years", "ITR filed for the last 2 years", "CIBIL score of 700+ preferred"],
};
export const DOCUMENTS = {
  salaried: ["PAN card & Aadhaar", "Last 3 months’ salary slips", "Last 6 months’ bank statement", "Form 16 / latest ITR"],
  self: ["PAN card & Aadhaar", "Last 2 years’ ITR with computation", "Last 12 months’ bank statement", "Business proof (GST / Udyam / registration)"],
};

let lendersRequest; // one request per page load, shared by every page; cleared on failure so Retry asks again
/** Active lenders from the API, in display order: { lenders (null while loading), error, retry }. */
export function useLenders() {
  const [state, setState] = useState({ lenders: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    lendersRequest ??= api.lenders().then((r) => r.lenders, (err) => { lendersRequest = null; throw err; });
    lendersRequest.then((lenders) => live && setState({ lenders, error: "" }), (err) => live && setState({ lenders: null, error: err.message }));
    return () => { live = false; };
  }, [attempt]);
  return { ...state, retry: () => { setState({ lenders: null, error: "" }); setAttempt((n) => n + 1); } };
}

/** Lender search: the short name, the id (sbi, pnb, bob…) or the registered name (FSA-16). */
export const matchesLender = (l, query) => {
  const q = query.trim().toLowerCase();
  return !q || [l.id, l.name, l.fullName].some((v) => v?.toLowerCase().includes(q));
};
