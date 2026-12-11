import { useSyncExternalStore } from "react";
import { api, getToken } from "./api";

// Dashboard activity: searches, saved offers, comparisons and request history, plus the applications and profile shown
// with them.
// - Logged in: the server is the source (I2). Kept in memory only, never in browser storage (SEC-07, S5); every change
//   is sent to the server, whose answer (the updated list) replaces the local copy.
// - Guest: kept in this browser (avodah.activity.guest) and merged into the account once, at login.
// - Offline development demo (no server): kept in this browser (avodah.activity.demo).
// Old per-customer copies (avodah.activity.<phone or email>, written before Phase 3.2) are merged at their owner's login
// and purged from the browser 30 days after this version first ran in it (README → "Browser data migration").

const LISTS = ["searches", "saved", "compares", "credit", "callbacks"];
const CAPS = { searches: 30, compares: 20 }; // newest kept; the server applies the same limits (100 for the others)
// `requests`: the account's callback and credit-report requests with their CRM status (from the server; null for guests and the
// offline demo, which show their browser lists instead). Not an activity list, so Clear activity never touches it (F10).
const EMPTY = { searches: [], saved: [], applications: [], compares: [], credit: [], callbacks: [], requests: null, profile: {}, status: "ready", error: "" };
const GUEST = "avodah.activity.guest";
const DEMO = "avodah.activity.demo";
const LEGACY = /^avodah\.activity\.(\d{10}|[^@\s]+@[^@\s]+)$/;
const WINDOW_START = "avodah.legacyMigrationStart";
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  remove: (k) => { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
  keys: () => { try { return Object.keys(localStorage); } catch { return []; } },
};
const read = (k) => {
  try {
    return { ...EMPTY, ...(JSON.parse(store.get(k)) ?? {}), status: "ready", error: "" };
  } catch {
    return { ...EMPTY };
  }
};
const lists = (s) => Object.fromEntries(LISTS.map((k) => [k, s?.[k] ?? []]));
const legacyKey = (id) => (id && LEGACY.test(`avodah.activity.${id}`) ? `avodah.activity.${id}` : null);
const capped = (k, list) => list.slice(0, CAPS[k] ?? 100);

let mode = "guest"; // "guest" | "account" | "demo"
let accountId = null;
let state = read(GUEST);
const listeners = new Set();
const emit = () => listeners.forEach((l) => l());

function commit(next) {
  state = next;
  if (mode !== "account") {
    const { status, error, ...data } = next; // eslint-disable-line no-unused-vars
    store.set(mode === "demo" ? DEMO : GUEST, JSON.stringify(data));
  }
  emit();
}

/* ---------- old per-customer copies: 30-day migration window, per browser ---------- */

const windowExpired = () => {
  const start = Number(store.get(WINDOW_START));
  return start > 0 && Date.now() - start >= WINDOW_MS;
};
/** Starts the window on this browser's first run of this version; once it has passed, removes every old copy but `keep`. */
function purgeLegacy(keep) {
  if (!store.get(WINDOW_START)) store.set(WINDOW_START, String(Date.now()));
  if (!windowExpired()) return;
  for (const k of store.keys()) if (LEGACY.test(k) && k !== keep) store.remove(k);
}

/* ---------- logged-in: load from and sync with the server ---------- */

let loadSeq = 0;
/** Loads the account's lists (`quiet`: without the loading state), then merges activity kept in this browser. */
async function loadAccount(quiet = false) {
  const seq = ++loadSeq;
  if (!quiet) commit({ ...state, status: "loading", error: "" });
  try {
    const data = await api.activity();
    if (seq !== loadSeq || mode !== "account") return; // logged out or switched account meanwhile
    commit({ ...state, ...lists(data), requests: data.requests ?? [], profile: { ...state.profile, ...data.profile }, status: "ready", error: "" });
    await mergeBrowserData();
  } catch (err) {
    if (seq === loadSeq && mode === "account") commit({ ...state, status: "error", error: err.message });
  }
}

/**
 * Merges guest activity and the customer's own old copy into the account. The server merge is idempotent, and the
 * browser copy is removed only after the server confirms, so a lost answer just means it runs again next time.
 */
async function mergeBrowserData() {
  const own = legacyKey(accountId);
  for (const k of [GUEST, own]) {
    if (!k || store.get(k) == null) continue;
    const local = read(k);
    const body = Object.fromEntries(LISTS.map((l) => [l, local[l].slice(0, 100)]).filter(([, v]) => v.length));
    try {
      if (Object.keys(body).length) {
        const merged = await api.mergeActivity(body);
        if (mode === "account") commit({ ...state, ...lists(merged) });
      }
      store.remove(k);
    } catch (err) {
      if (err.status === 400) store.remove(k); // malformed: it can never be accepted, so don't retry it forever
    }
  }
  if (own && windowExpired()) store.remove(own); // after the window the old copy goes, merged or not
}

const latest = {}; // per list: only the answer to the newest change is applied
/** Logged in: sends a change already shown on screen; the server's list replaces ours, a failure reloads. */
function send(list, request) {
  if (mode !== "account") return; // guests and the demo keep changes in this browser only
  const n = (latest[list] = (latest[list] ?? 0) + 1);
  request().then(
    (r) => { if (mode === "account" && latest[list] === n && Array.isArray(r?.list)) commit({ ...state, [list]: r.list }); },
    () => { if (mode === "account") loadAccount(); },
  );
}

/* ---------- switching user ---------- */

/** Switches the active user: an account (logged in, with a token), the offline demo (no token) or a guest (null). */
export function setActivityUser(id) {
  loadSeq++; // answers meant for the previous user are ignored
  accountId = id || null;
  if (!id) {
    mode = "guest";
    state = read(GUEST);
    emit();
    purgeLegacy(null);
  } else if (getToken()) {
    mode = "account";
    state = { ...EMPTY, status: "loading" };
    emit();
    purgeLegacy(legacyKey(id)); // the customer's own old copy is merged first, then removed
    loadAccount();
  } else {
    // Offline development demo: everything stays in this browser; guest activity is folded in as before.
    mode = "demo";
    const guest = read(GUEST);
    const mine = read(DEMO);
    const merged = { ...mine, profile: { ...guest.profile, ...mine.profile } };
    for (const k of ["searches", "saved", "applications", "compares", "credit", "callbacks"]) {
      const by = k === "saved" ? "key" : k === "searches" ? "query" : "ts";
      const seen = new Set();
      merged[k] = [...guest[k], ...mine[k]].sort((a, b) => b.ts - a.ts).filter((x) => (seen.has(x[by]) ? false : seen.add(x[by])));
    }
    store.remove(GUEST);
    commit(merged);
    purgeLegacy(null);
  }
}

/** Logout: drops the account's data from memory and its old per-customer browser copy. Guest activity is kept. */
export function endAccount(id) {
  const own = legacyKey(id);
  if (own) store.remove(own);
  setActivityUser(null);
}

/** Retry after the dashboard's data failed to load. */
export const reloadActivity = () => mode === "account" && loadAccount();

const subscribe = (l) => (listeners.add(l), () => listeners.delete(l));
export const useActivity = () => useSyncExternalStore(subscribe, () => state);

/* ---------- changes ---------- */

const now = () => Date.now();

export function logSearch(s) {
  commit({ ...state, searches: capped("searches", [{ ...s, ts: now() }, ...state.searches.filter((x) => x.query !== s.query)]) });
  send("searches", () => api.logActivity("searches", s));
}
export function removeSearch(query) {
  commit({ ...state, searches: state.searches.filter((x) => x.query !== query) });
  send("searches", () => api.removeActivity("searches", query));
}

export const isSaved = (k) => state.saved.some((x) => x.key === k);
export function toggleSaved(offer) {
  const exists = state.saved.some((x) => x.key === offer.key);
  commit({ ...state, saved: exists ? state.saved.filter((x) => x.key !== offer.key) : capped("saved", [{ ...offer, ts: now() }, ...state.saved]) });
  send("saved", () => (exists ? api.removeActivity("saved", offer.key) : api.logActivity("saved", offer)));
  return !exists;
}

/** Shown at once; logged in, the application itself was already created on the server. */
export function addApplication(app) {
  commit({ ...state, applications: [{ ...app, ts: now() }, ...state.applications] });
}
/** Replaces the list with the server's: it has applications from other devices and the stage CRM staff set. */
export function setApplications(list) {
  const applications = list.map((a) => ({
    key: `${a.type}:${a.id}`, lenderId: a.id, name: a.name, type: a.type, // logo: looked up from the lender list on screen
    rate: a.rate, emi: a.emi, amount: a.loanAmount, tenure: (a.tenureMonths ?? 0) / 12,
    ref: a.ref, status: a.status, stage: a.stage, emp: a.emp, pincode: a.pincode, ts: a.ts,
  }));
  commit({ ...state, applications });
}
export function logCompare(names, type) {
  commit({ ...state, compares: capped("compares", [{ names, type, ts: now() }, ...state.compares]) });
  send("compares", () => api.logActivity("compares", { names, type }));
}
// Logged in, the server records callback and credit-report requests itself: reload instead of adding a second copy.
export function logCredit(r) {
  if (mode === "account") return loadAccount(true);
  commit({ ...state, credit: capped("credit", [{ ...r, ts: now() }, ...state.credit]) });
}
export function logCallback(r) {
  if (mode === "account") return loadAccount(true);
  commit({ ...state, callbacks: capped("callbacks", [{ ...r, ts: now() }, ...state.callbacks]) });
}
export const updateProfile = (p) => commit({ ...state, profile: { ...state.profile, ...p } });

/** Clears the five activity lists (logged in: on the server, on every device). Applications and profile are kept. */
export function clearActivity() {
  commit({ ...state, ...lists({}) });
  if (mode === "account") api.clearActivity().then((r) => mode === "account" && commit({ ...state, ...lists(r) }), () => loadAccount());
}
