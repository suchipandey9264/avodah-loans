import { defineConfig } from "drizzle-kit";

try {
  process.loadEnvFile(".env"); // drizzle-kit doesn't read backend/.env by itself
} catch { /* no .env file: use the variables already set in the environment */ }

// `npm run db:generate` turns changes in src/db/schema.js into SQL migrations in ./drizzle.
// The server does not migrate on start (see src/lib/db.js): `npm run db:migrate` applies them only when run on purpose.
// The CRM repo owns the shared database's schema — never generate or apply migrations against it without its owner's approval.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.js",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
