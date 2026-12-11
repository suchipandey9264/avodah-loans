import { defineConfig } from "drizzle-kit";
import { requireLocalDatabase } from "./src/lib/localDb.js";

try {
  process.loadEnvFile(".env"); // drizzle-kit doesn't read backend/.env by itself
} catch { /* no .env file: use the variables already set in the environment */ }

// drizzle-kit loads this file in its own process, so argv names the command. Only these never connect to a database;
// any other (push, migrate, pull, introspect, studio, or one added later) must use a local one.
// Not covered: a command given --url/--schema instead of this config file never loads it.
const OFFLINE = new Set(["generate", "check", "up", "drop", "export"]);
const command = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
if (!OFFLINE.has(command)) requireLocalDatabase(`drizzle-kit ${command ?? ""}`.trim());

// `npm run db:generate` turns changes in src/db/schema.js into SQL migrations in ./drizzle.
// The server does not migrate on start (see src/lib/db.js): `npm run db:migrate` applies them only when run on purpose.
// The CRM repo owns the shared database's schema — never generate or apply migrations against it without its owner's approval.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.js",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
