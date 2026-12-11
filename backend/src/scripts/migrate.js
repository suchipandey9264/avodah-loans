// Applies pending SQL migrations from ./drizzle — only when run on purpose (the server no longer migrates on start).
// The shared database's schema is owned by the CRM repo, so this only runs against a local database (lib/localDb.js).
// Run: npm run db:migrate
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDB, connectDB, db } from "../lib/db.js";
import { requireLocalDatabase } from "../lib/localDb.js";

requireLocalDatabase("npm run db:migrate");
await connectDB();
await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
await closeDB();
console.log("Migrations are up to date.");
