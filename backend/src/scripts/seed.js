// Loads the sample lender catalogue (src/data/loans.js) into PostgreSQL. Run: npm run seed (tables must already exist).
// Insert-only (D1): adds lenders that are missing and never changes existing ones, so rates, products and active flags
// edited in the CRM survive a re-run. Safe to re-run.
import { LENDERS } from "../data/loans.js";
import { lenders } from "../db/schema.js";
import { closeDB, connectDB, db } from "../lib/db.js";
import { requireLocalDatabase } from "../lib/localDb.js";

requireLocalDatabase("npm run seed"); // sample lenders must never reach the shared database
await connectDB();
const rows = LENDERS.map((l, sortOrder) => ({ ...l, sortOrder, active: true }));
const added = await db.insert(lenders).values(rows).onConflictDoNothing({ target: lenders.id }).returning({ id: lenders.id });
console.log(`Lenders: ${added.length} added, ${rows.length - added.length} already present (left unchanged)`);
await closeDB();
