// Manual database tools (db:migrate, seed, drizzle-kit push/migrate/pull/studio) may only touch a database on this
// computer: the shared database's schema is owned by the CRM repo. No override on purpose — that needs a reviewed change.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why a manual database tool must not use `url`, or null when it is a local database outside production. */
export function localDatabaseProblem(url = process.env.DATABASE_URL, nodeEnv = process.env.NODE_ENV) {
  if (["production", "prod"].includes(String(nodeEnv ?? "").trim().toLowerCase())) return "NODE_ENV is production";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "DATABASE_URL is missing or not a postgresql:// URL";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) return "DATABASE_URL is missing or not a postgresql:// URL";
  // pg copies every query parameter into the connection settings: ?host= / ?hostaddr= would override the host checked below.
  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) return "DATABASE_URL sets the host in a query parameter (host/hostaddr)";
  return LOCAL_HOSTS.has(parsed.hostname) ? null : "DATABASE_URL does not point at a database on this computer (localhost, 127.0.0.1 or ::1)";
}

/** Exits with code 1 before any connection unless the database is local; never prints the URL. */
export function requireLocalDatabase(command) {
  const problem = localDatabaseProblem();
  if (!problem) return;
  console.error(`Refusing to run ${command}: ${problem}. The shared database's schema is owned by the CRM repo, so this ` +
    "command only runs against a local database (see README \"Database migrations\").");
  process.exit(1);
}
