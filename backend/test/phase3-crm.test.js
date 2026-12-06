// Phase 3 website ↔ CRM integration — regression tests. Throwaway in-memory PostgreSQL only (harness.js); never Neon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { NEEDS_CRM, startStack } from "./harness.js";

const BACKEND = fileURLToPath(new URL("..", import.meta.url));

/** Runs the seed script against `url` with exactly this env (never backend/.env); resolves { code, out }. */
const runSeed = (url) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["src/scripts/seed.js"], { cwd: BACKEND, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL: url, PG_POOL_MAX: "1" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("exit", (code) => resolve({ code, out }));
});

if (NEEDS_CRM) test("Phase 3 CRM integration tests", { skip: NEEDS_CRM }, () => {});
else {
  const stack = await startStack();
  const lender = async (id) => (await stack.sql(`select name, lowest_rate, active, products from lenders where id = '${id}'`))[0];
  try {
    await test("D1: re-running the seed adds missing lenders and never overwrites lenders edited in the CRM", async () => {
      const total = (await stack.sql("select count(*)::int as n from lenders"))[0].n;
      const products = JSON.stringify([{ type: "home", rate: 6.95, maxAmount: 50000000, maxTenure: 30 }]);
      // CRM staff edit lenders (throwaway database): rename + reprice SBI, deactivate Bank of India, remove HDFC.
      await stack.sql(`update lenders set name = 'SBI (CRM edit)', lowest_rate = 6.95, products = '${products}' where id = 'sbi'`);
      await stack.sql("update lenders set active = false where id = 'boi'");
      const hdfc = await lender("hdfc");
      await stack.sql("delete from lenders where id = 'hdfc'");

      const run = await runSeed(stack.DATABASE_URL);
      assert.equal(run.code, 0, run.out);
      assert.match(run.out, new RegExp(`Lenders: 1 added, ${total - 1} already present`));

      const sbi = await lender("sbi");
      assert.deepEqual([sbi.name, sbi.lowest_rate, sbi.products], ["SBI (CRM edit)", 6.95, JSON.parse(products)], "the CRM's edit was overwritten");
      assert.equal((await lender("boi")).active, false, "a lender deactivated in the CRM was switched back on");
      assert.deepEqual(await lender("hdfc"), hdfc, "the missing lender was not added back from the catalogue");

      const again = await runSeed(stack.DATABASE_URL);
      assert.equal(again.code, 0, again.out);
      assert.match(again.out, new RegExp(`Lenders: 0 added, ${total} already present`));
      assert.equal((await stack.sql("select count(*)::int as n from lenders"))[0].n, total);
    });
  } finally {
    await stack.stop();
    setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
  }
}
