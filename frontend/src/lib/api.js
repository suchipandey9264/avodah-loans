// Client for the AvodahLoans backend (../backend). In dev, Vite proxies /api to http://localhost:4000.
// In production set VITE_API_URL to the deployed API origin (e.g. https://api.avodahloans.com).

const BASE = (import.meta.env.VITE_API_URL ?? "") + "/api";
const TOKEN_KEY = "avodah.token";

export const getToken = () => {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
};
const setToken = (t) => {
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* storage unavailable */ }
};

// Lookups (GET) are retried on 502/503/504 or a network error. Saves are retried only on 503 (and never when they
// carry a captcha token): our API answers 503 when the database is unreachable and nothing was saved. A browser can't tell whether a failed or 504'd save
// reached the server, so those aren't retried — that would risk a duplicate (FSA-01). Waits ~0.5s, 1s, 2s, 3s.
const UNREACHABLE = new Set([502, 503, 504]);
const RETRY_DELAYS = [500, 1000, 2000, 3000];
const UNAVAILABLE_MSG = "Our server is temporarily unavailable. Please try again in a moment.";
const TIMEOUT_MSG = "The server is taking too long to answer. Please check your connection and try again.";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const SESSION_ENDED = "avodah:session-ended";

async function request(path, { method = "GET", body, query, blob = false } = {}) {
  const qs = query ? "?" + new URLSearchParams(query) : "";
  const token = getToken();
  const file = body instanceof Blob; // uploads send the file itself, not JSON
  const lookup = method === "GET";
  // A captcha token works only once: a retried save would fail the security check (and use up the hourly allowance)
  // instead of showing "temporarily unavailable", so captcha-protected saves are never retried (M2).
  const retrySave = !lookup && !body?.captchaToken;
  // Each attempt gets 15 s, and nothing is retried after that (FSA-02); file uploads and downloads get 120 s.
  const timeout = file || blob ? 120_000 : 15_000;
  const init = {
    method,
    headers: {
      ...(body && { "Content-Type": file ? "application/octet-stream" : "application/json" }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: file ? body : body ? JSON.stringify(body) : undefined,
  };

  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(BASE + path + qs, { ...init, signal: AbortSignal.timeout(timeout) });
      const retry = lookup ? UNREACHABLE.has(res.status) : retrySave && res.status === 503;
      if (!retry || attempt >= RETRY_DELAYS.length) break;
    } catch (err) {
      if (err.name === "TimeoutError") throw Object.assign(new Error(TIMEOUT_MSG), { status: 0 });
      if (!lookup || attempt >= RETRY_DELAYS.length) throw Object.assign(new Error(UNAVAILABLE_MSG), { status: 0 });
    }
    await wait(RETRY_DELAYS[attempt]);
  }

  // A 401 on a request that carried a token: this session has ended (expired, or "log out of all devices" on another
  // device). Remove the token and tell the app, so it shows the logged-out state (SEC-04). Outages are 503, never 401.
  if (res.status === 401 && token) {
    setToken(null);
    window.dispatchEvent(new Event(SESSION_ENDED));
  }
  if (blob && res.ok) return res.blob();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const fallback = UNREACHABLE.has(res.status) ? UNAVAILABLE_MSG : `Request failed (${res.status})`;
    // `fields` maps field names to the server's validation messages (see backend/src/lib/validate.js).
    throw Object.assign(new Error(data.error ?? fallback), { status: res.status, fields: data.fields ?? {} });
  }
  return data;
}

export const api = {
  // Catalogue
  loanTypes: () => request("/loan-types"),
  lenders: (query) => request("/lenders", { query }),
  lender: (id) => request(`/lenders/${encodeURIComponent(id)}`),
  offers: ({ type, amount, tenure, annualIncome }) => request("/offers", { query: { type, amount, tenure, income: annualIncome } }),
  siteSettings: () => request("/site-settings"),
  emi: (principal, rate, months) => request("/emi", { method: "POST", body: { principal, rate, months } }),

  // Auth
  /** contact = { phone } or { email }, plus captchaToken when captcha is on */
  sendOtp: (contact) => request("/auth/otp", { method: "POST", body: contact }),
  async verifyOtp(contact, otp, name) {
    const out = await request("/auth/verify", { method: "POST", body: { ...contact, otp, name } });
    setToken(out.token);
    return out.user;
  },
  me: () => request("/auth/me"),
  async logout() {
    try { await request("/auth/logout", { method: "POST" }); } finally { setToken(null); }
  },
  /** Ends every session of this customer, on all devices. Throws if the server didn't confirm (still logged in). */
  async logoutAll() {
    await request("/auth/logout-all", { method: "POST" });
    setToken(null);
  },

  // Dashboard
  activity: () => request("/me/activity"),
  /** Folds activity kept in this browser into the account (idempotent). */
  mergeActivity: (lists) => request("/me/activity/merge", { method: "POST", body: lists }),
  /** list: "searches" (key = its query) | "saved" (key = its key) */
  removeActivity: (list, key) => request(`/me/activity/${list}`, { method: "DELETE", query: { key } }),
  /** Clears searches, saved offers, comparisons and request history (applications and profile are kept). */
  clearActivity: () => request("/me/activity", { method: "DELETE" }),
  /** list: "searches" | "saved" | "compares" | "credit" | "callbacks" */
  logActivity: (list, item) => request(`/me/activity/${list}`, { method: "POST", body: item }),
  updateProfile: (profile) => request("/me/profile", { method: "PATCH", body: profile }),
  apply: (offer) => request("/applications", { method: "POST", body: offer }),
  applications: () => request("/applications"),

  // Documents
  documents: () => request("/me/documents"),
  /** kind: one of the CRM document types — "pan", "aadhaar", "salary_slip", "bank_statement"… */
  uploadDocument: (kind, file) => request("/me/documents", { method: "POST", query: { kind, name: file.name }, body: file }),
  documentFile: (id) => request(`/me/documents/${encodeURIComponent(id)}`, { blob: true }),
  deleteDocument: (id) => request(`/me/documents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Lead forms
  requestCallback: (lead) => request("/leads/callback", { method: "POST", body: lead }),
  requestCreditReport: (lead) => request("/leads/credit-report", { method: "POST", body: lead }),
};
