import { createContext, useContext, useEffect, useState } from "react";
import { endAccount, setActivityUser, setApplications, updateProfile } from "./activity";
import { SESSION_ENDED, api, getToken } from "./api";

// Session kept in this browser. The token (when the backend issued one) lives in lib/api.js.
// user = { id, name, phone, email, since, demo? } — `id` is the phone or email they signed in with;
// `demo` marks the dev-only "server offline" login, the one kind of session without a token.
const AuthCtx = createContext(null);
const KEY = "avodah.session";

const read = () => {
  try {
    const u = JSON.parse(localStorage.getItem(KEY));
    if (u && !u.demo && !getToken()) { // no token = the server never knew this session: not logged in
      localStorage.removeItem(KEY);
      return null;
    }
    return u ? { ...u, id: u.id ?? u.phone ?? u.email } : null; // older sessions only stored { phone }
  } catch {
    return null;
  }
};

const initial = read();
setActivityUser(initial?.id ?? null);

/** The server is the source of truth for the profile and applications (CRM staff update them too). */
function loadAccount(profile) {
  if (profile && Object.keys(profile).length) updateProfile(profile);
  api.applications().then(setApplications, () => {}); // offline: keep this browser's copy
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(initial);

  /** Starts a session from the backend's user object (or a local demo one). */
  const login = ({ id, name = "", phone = null, email = null, since, profile, demo }) => {
    const u = { id, name, phone, email, since: since ?? user?.since ?? Date.now(), ...(demo && { demo: true }) };
    setUser(u);
    setActivityUser(id);
    if (getToken()) loadAccount(profile);
    const contact = { ...(phone && { phone }), ...(email && { email }) }; // the name stays on the account (B-4)
    if (Object.keys(contact).length) updateProfile(contact);
    try { localStorage.setItem(KEY, JSON.stringify(u)); } catch { /* storage unavailable */ }
  };

  // Logout: the account's data leaves memory and this browser (its old per-customer copy too); guest activity is kept.
  const clear = () => {
    endAccount(user?.id);
    setUser(null);
    try { localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
  };
  const logout = () => {
    api.logout().catch(() => {});
    clear();
  };
  /** Logs out on every device; throws (and stays logged in here) if the server didn't confirm. */
  const logoutAll = async () => {
    await api.logoutAll();
    clear();
  };

  // The API answered 401 to this session (expired or ended elsewhere): log out here too.
  useEffect(() => {
    if (!user || user.demo) return; // logged-out visitors and the offline demo have no session to end
    // A 401 can arrive while the page is loading, before this listener exists (INT-D03): the token is already gone, so
    // finish that logout now.
    if (!getToken()) return clear();
    window.addEventListener(SESSION_ENDED, clear);
    return () => window.removeEventListener(SESSION_ENDED, clear);
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!initial || !getToken()) return;
    api.me().then(({ user: u }) => {
      // CRM staff may have corrected the name since this browser stored it (B-4).
      const next = { ...initial, name: u.name ?? "" };
      setUser(next);
      try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
      loadAccount(u.profile);
    }, (err) => { if (err.status === 401) api.logout().catch(() => {}).finally(clear); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per page load: re-running on each render would call /auth/me again

  return <AuthCtx.Provider value={{ user, login, logout, logoutAll }}>{children}</AuthCtx.Provider>;
}

export const useAuth = () => useContext(AuthCtx);

/** "+91 98765 43210" or the email address. */
export const contactLabel = (u) => (u?.phone ? `+91 ${u.phone.slice(0, 5)} ${u.phone.slice(5)}` : u?.email ?? "");
