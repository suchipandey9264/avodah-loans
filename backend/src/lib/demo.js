import { localDatabaseProblem } from "./localDb.js";
import { email, phone } from "./validate.js";

// Demo login (OTP_DEMO=true, only with NODE_ENV=development): any 6 digits log in and the code is shown on screen.
// With a local database it covers everyone, as in development. With any other database it covers ONLY the internal test
// contacts listed in OTP_DEMO_CONTACTS: everyone else must enter the real code, so real customers' accounts stay closed.

/** OTP_DEMO_CONTACTS → { contacts, error }: entries normalised like /auth/otp does; error never repeats an entry. */
export function parseDemoContacts(raw) {
  const entries = String(raw ?? "").split(",").map((s) => s.trim());
  if (!entries.some(Boolean)) return { contacts: new Set(), error: "OTP_DEMO_CONTACTS is empty" };
  const contacts = new Set();
  for (const entry of entries) {
    const parsed = entry.includes("@") ? email.safeParse(entry) : phone.safeParse(entry);
    if (!entry || !parsed.success) {
      return { contacts: new Set(), error: "OTP_DEMO_CONTACTS has an entry that is not a 10-digit mobile number or an email address" };
    }
    contacts.add(parsed.data);
  }
  return { contacts, error: null };
}

const ON = process.env.OTP_DEMO === "true" && process.env.NODE_ENV === "development";
const LOCAL = ON && !localDatabaseProblem();
const LIST = ON && !LOCAL ? parseDemoContacts(process.env.OTP_DEMO_CONTACTS) : { contacts: new Set(), error: null };

/** Why demo login can't run with this configuration (server.js refuses to start), or null. No URL, no contacts. */
export const demoConfigProblem = () => (ON && !LOCAL && LIST.error ? `${localDatabaseProblem()} and ${LIST.error}` : null);
/** Demo login limited to the allowlist (a database that isn't local); the number of contacts, for the startup notice. */
export const demoRestricted = ON && !LOCAL && !LIST.error;
export const demoContactCount = LIST.contacts.size;
/** Demo login for this phone/email, as normalised by /auth/otp and /auth/verify? Exact match only. */
export const demoFor = (value) => LOCAL || (demoRestricted && LIST.contacts.has(value));
/** Only local development prints demo codes to the log. */
export const demoLogsCodes = LOCAL;
