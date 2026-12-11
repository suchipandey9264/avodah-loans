// Phase 2 data-integrity fixes — regression tests. Throwaway in-memory PostgreSQL only (harness.js); never Neon.
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { CAPTCHA, NEEDS_CRM, captchaOn, startStack, wait, within } from "./harness.js";
import { NEEDS_BROWSER, launchBrowser, startSite } from "./site.js";

if (NEEDS_CRM) test("Phase 2 data-integrity tests", { skip: NEEDS_CRM }, () => {});
else {
  const stack = await startStack();
  const call = (method, path, body, token) =>
    fetch(stack.apiUrl + path, { method, headers: { ...(body && { "Content-Type": "application/json" }), ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  const login = async (phone, name) => (await call("POST", "/auth/verify", { phone, otp: "000000", ...(name !== undefined && { name }) })).json;
  /** Sends a POST and hangs up right away, without waiting for the answer (the server still handles it). */
  const dropped = (path, body) => new Promise((resolve) => {
    const b = JSON.stringify(body);
    const sock = net.connect(stack.apiPort, "127.0.0.1", () => {
      const head = [`POST /api${path} HTTP/1.1`, "Host: 127.0.0.1", "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(b)}`, "Connection: close"];
      sock.write(head.join("\r\n") + "\r\n\r\n" + b);
      setTimeout(() => { sock.destroy(); resolve(); }, 5);
    });
    sock.on("error", () => resolve());
  });
  const user = async (phone) => (await stack.sql(`select name, profile from users where phone = '${phone}'`))[0];
  const offer = { id: "sbi", name: "State Bank of India", type: "home", loanAmount: 3500000, tenureMonths: 240, emp: "salaried", pincode: "400001" };
  let site, browser;
  try {
    /* ---------- 2.4: database outages ---------- */
    await test("FSA-04/FSA-13: with the database down, protected routes answer 503 (not 401) and public tools keep working", async () => {
      const { token } = await login("9200000001", "Down Test");
      await stack.stopDb();
      try {
        const me = await call("GET", "/me/activity", null, token);
        assert.equal(me.status, 503, "a 401 here would log the customer out");
        assert.match(me.json.error, /temporarily unavailable/);
        assert.equal((await call("GET", "/auth/me", null, token)).status, 503);
        assert.equal((await call("POST", "/emi", { principal: 1200, rate: 0, months: 12 }, token)).status, 200);
        assert.equal((await call("GET", "/lenders")).status, 503);
      } finally {
        await stack.startDb();
      }
      assert.equal((await call("GET", "/me/activity", null, token)).status, 200, "works again once the database is back");
      assert.equal((await call("GET", "/me/activity", null, "not-a-real-token")).status, 401, "a bad token is still a 401");
    });

    /* ---------- 2.3: all-or-nothing lead saves ---------- */
    await test("INT-08: if the activity entry can't be saved, the lead isn't saved either (no duplicate on retry)", async () => {
      await stack.restartApi(); // fresh hourly lead limits
      const { token } = await login("9200000002", "Lead Test");
      await stack.sql("alter table activities rename to activities_hidden"); // throwaway test database only
      let r;
      try {
        r = await call("POST", "/leads/callback", { captchaToken: CAPTCHA, name: "Lead Test", phone: "9200000002" }, token);
      } finally {
        await stack.sql("alter table activities_hidden rename to activities");
      }
      assert.equal(r.status, 500);
      const [{ n }] = await stack.sql("select count(*)::int as n from leads where phone = '9200000002'");
      assert.equal(n, 0, "the lead must be rolled back with the activity entry");
      const ok = await call("POST", "/leads/callback", { captchaToken: CAPTCHA, name: "Lead Test", phone: "9200000002" }, token);
      assert.equal(ok.status, 201);
      const [row] = await stack.sql("select count(*)::int as n, (select jsonb_array_length(callbacks) from activities a join users u on u.id = a.user_id where u.phone = '9200000002') as acts from leads where phone = '9200000002'");
      assert.deepEqual(row, { n: 1, acts: 1 });
    });

    await test("FSA-12: submissions that failed during a database outage don't use up the hourly lead allowance", async () => {
      await stack.restartApi(); // fresh hourly lead limits
      const body = { captchaToken: CAPTCHA, name: "Outage Lead", phone: "9200000010" };
      await stack.stopDb();
      try {
        for (let i = 0; i < 6; i++) assert.equal((await call("POST", "/leads/callback", body)).status, 503); // the browser retries a 503 four times
      } finally {
        await stack.startDb();
      }
      assert.equal((await call("POST", "/leads/callback", body)).status, 201, "locked out for an hour by our own outage");
    });

    await test("M1: hanging up before the answer doesn't get round the hourly lead limit", async () => {
      await stack.restartApi(); // fresh hourly lead limits
      const body = { captchaToken: CAPTCHA, name: "Drop Bot", phone: "9200000011" };
      for (let i = 0; i < 8; i++) await dropped("/leads/callback", body);
      await wait(3000); // let the server finish the dropped requests
      const r = await call("POST", "/leads/callback", body);
      assert.equal(r.status, 429, `the limit was bypassed: HTTP ${r.status}`);
      const [{ n }] = await stack.sql("select count(*)::int as n from leads where phone = '9200000011'");
      assert.ok(n <= 5, `${n} leads saved from one IP (limit 5 per hour)`);
    });
    await test("P1: hanging up before the answer doesn't get round the per-number code limit (3 per 10 minutes)", async () => {
      await stack.restartApi(); // fresh per-IP and per-number code limits
      for (let i = 0; i < 3; i++) await dropped("/auth/otp", { captchaToken: CAPTCHA, phone: "9200000012" });
      await wait(3000);
      const r = await call("POST", "/auth/otp", { captchaToken: CAPTCHA, phone: "9200000012" });
      assert.equal(r.status, 429, `a 4th code was sent: HTTP ${r.status}`);
      assert.match(r.json.error, /this number or email/);
    });

    /* ---------- 2.2: no duplicate applications ---------- */
    await test("F4: two identical applications sent at the same moment give one row and the same reference", async () => {
      const { token } = await login("9200000003", "Apply Test");
      const [a, b] = await Promise.all([call("POST", "/applications", offer, token), call("POST", "/applications", offer, token)]);
      assert.deepEqual([a.status, b.status].sort(), [200, 201]);
      assert.equal(a.json.ref, b.json.ref);
      const again = await call("POST", "/applications", offer, token);
      assert.equal(again.status, 200);
      assert.equal(again.json.ref, a.json.ref);
      const [{ n }] = await stack.sql("select count(*)::int as n from applications a join users u on u.id = a.user_id where u.phone = '9200000003'");
      assert.equal(n, 1);
    });
    await test("F4: a different amount, or the same offer after a rejection, is a new application", async () => {
      const { token } = await login("9200000003");
      assert.equal((await call("POST", "/applications", { ...offer, loanAmount: 3600000 }, token)).status, 201);
      await stack.sql("update applications set status = 'rejected' where loan_amount = 3500000 and user_id = (select id from users where phone = '9200000003')");
      assert.equal((await call("POST", "/applications", offer, token)).status, 201);
      const { token: other } = await login("9200000004", "Other Customer");
      assert.equal((await call("POST", "/applications", offer, other)).status, 201, "another customer's identical application is not a duplicate");
    });

    /* ---------- 2.6 / B-4: CRM staff own the customer's name ---------- */
    await test("B-4: logging in again with a different name keeps the account's (CRM-corrected) name", async () => {
      await stack.restartApi(); // fresh per-IP login limits
      await login("9200000005", "Asha Rao");
      await stack.sql("update users set name = 'Asha R Rao' where phone = '9200000005'"); // staff correct it in the CRM
      const again = await login("9200000005", "Asha");
      assert.equal(again.user.name, "Asha R Rao");
      assert.equal((await user("9200000005")).name, "Asha R Rao");
    });
    await test("B-4: the typed name is used only when the account has none", async () => {
      assert.equal((await login("9200000006", "")).user.name, "");
      assert.equal((await login("9200000006", "New Name")).user.name, "New Name");
    });
    await test("B-4: the profile can't change the name, and no profile copy of it is kept", async () => {
      const { token } = await login("9200000005");
      const r = await call("PATCH", "/me/profile", { name: "Someone Else", city: "Pune" }, token);
      assert.equal(r.status, 200);
      const u = await user("9200000005");
      assert.equal(u.name, "Asha R Rao");
      assert.equal(u.profile.city, "Pune");
      assert.equal("name" in u.profile, false);
      assert.equal((await call("GET", "/auth/me", null, token)).json.user.name, "Asha R Rao", "the website shows the account name");
    });

    /* ---------- 2.5 / B-5: employment merge, annual income, type switching ---------- */
    await test("INT-03/INT-06 (B-5): a salaried customer's monthly salary is saved as annual income (12 ×); edits merge", async () => {
      await stack.restartApi(); // fresh per-IP login limits
      const { token } = await login("9200000007", "Emp Test");
      const patch = (body) => call("PATCH", "/me/profile", body, token);
      assert.equal((await patch({ emp: "salaried", employment: { company: "Infosys", designation: "Engineer", monthlySalary: "80000", existingEmi: "5000", updatedAt: 1 } })).status, 200);
      let e = (await user("9200000007")).profile.employment;
      assert.equal(e.annualIncome, "960000");
      assert.equal((await patch({ employment: { designation: "Lead", updatedAt: 2 } })).status, 200);
      e = (await user("9200000007")).profile.employment;
      assert.deepEqual([e.company, e.designation, e.monthlySalary, e.annualIncome], ["Infosys", "Lead", "80000", "960000"], "untouched fields are kept");
      await patch({ employment: { monthlySalary: "90000", updatedAt: 3 } });
      assert.equal((await user("9200000007")).profile.employment.annualIncome, "1080000", "the website's own figure follows the salary");
      await patch({ employment: { company: "", updatedAt: 4 } });
      assert.equal("company" in (await user("9200000007")).profile.employment, false, "\"\" clears a field");
    });
    await test("B-5: an income corrected by CRM staff is never replaced by a figure worked out from the salary", async () => {
      const { token } = await login("9200000007");
      await stack.sql(`update users set profile = jsonb_set(profile, '{employment,annualIncome}', '1500000') where phone = '9200000007'`); // as the CRM stores it: a number
      await call("PATCH", "/me/profile", { employment: { monthlySalary: "95000", designation: "Manager", updatedAt: 5 } }, token);
      const e = (await user("9200000007")).profile.employment;
      assert.equal(e.annualIncome, 1500000);
      assert.deepEqual([e.monthlySalary, e.designation], ["95000", "Manager"]);
    });
    await test("B-5: an income stored before this change (no website marker) is treated as the CRM's and kept", async () => {
      const { token } = await login("9200000008", "Legacy Income");
      await stack.sql(`update users set profile = '{"emp":"salaried","employment":{"annualIncome":"700000"}}' where phone = '9200000008'`);
      await call("PATCH", "/me/profile", { employment: { monthlySalary: "100000", updatedAt: 1 } }, token);
      assert.equal((await user("9200000008")).profile.employment.annualIncome, "700000");
    });
    await test("B-5: pensioners' monthly pension is saved as annual income too", async () => {
      const { token } = await login("9200000009", "Pension Test");
      await call("PATCH", "/me/profile", { emp: "retired", employment: { monthlyPension: "30000", updatedAt: 1 } }, token);
      assert.equal((await user("9200000009")).profile.employment.annualIncome, "360000");
    });
    await test("Employment type switch: the old type's own fields are cleared; shared fields are kept", async () => {
      const { token } = await login("9200000007");
      await call("PATCH", "/me/profile", { emp: "business", employment: { businessName: "Rao Traders", updatedAt: 6 } }, token);
      const { profile } = await user("9200000007");
      assert.equal(profile.emp, "business");
      for (const k of ["designation", "monthlySalary"]) assert.equal(k in profile.employment, false, k);
      assert.deepEqual([profile.employment.businessName, profile.employment.existingEmi, profile.employment.annualIncome], ["Rao Traders", "5000", 1500000]);
    });
    await test("B-5: customers can't set the website's income marker themselves", async () => {
      const { token } = await login("9200000007");
      const r = await call("PATCH", "/me/profile", { websiteAnnualIncome: "1500000" }, token);
      assert.equal(r.status, 400);
      assert.match(r.json.error, /can't be changed/);
    });

    /* ---------- browser: 2.1, 2.4, 2.7, 2.8 ---------- */
    if (NEEDS_BROWSER) {
      await test("Phase 2 browser checks", { skip: NEEDS_BROWSER }, () => {});
    } else {
      site = await startSite(stack.apiPort);
      browser = await launchBrowser();
      const newPage = async () => {
        const p = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
        p.errors = [];
        p.on("pageerror", (e) => p.errors.push(e.message));
        p.setDefaultTimeout(15000);
        p.setDefaultNavigationTimeout(30000); // page loads from the development server occasionally take >15 s on a busy machine
        return p;
      };
      const siteLogin = async (p, phone, name, next = "/dashboard") => {
        await p.goto(`${site.url}/login?next=${encodeURIComponent(next)}`);
        await p.fill("#l-name", name); await p.fill("#l-contact", phone);
        await p.getByRole("button", { name: /Send OTP/ }).click();
        await p.getByRole("button", { name: "Fill it" }).click();
        await p.getByRole("button", { name: /Verify & continue/ }).click();
        await p.waitForURL((u) => !u.pathname.startsWith("/login"));
      };

      await test("FSA-13: a database outage doesn't log the customer out of the website", async () => {
        await stack.restartApi();
        const p = await newPage();
        try {
          await siteLogin(p, "9200000101", "Stay Logged");
          await stack.stopDb();
          try {
            await p.reload();
            await wait(9000); // GET /auth/me is retried on 503 (~6.5 s), then given up
            assert.equal(new URL(p.url()).pathname, "/dashboard");
            assert.ok(await p.evaluate(() => localStorage.getItem("avodah.token")), "the session token was removed");
          } finally {
            await stack.startDb();
          }
        } finally {
          await p.context().close();
        }
      });

      await test("2.1: lookups (GET) are still retried after a 503", async () => {
        const p = await newPage();
        try {
          await siteLogin(p, "9200000102", "Retry Lookup");
          let n = 0;
          await p.route("**/api/me/documents", (r) => (r.request().method() === "GET" && ++n === 1 ? r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' }) : r.continue()));
          await p.goto(site.url + "/dashboard?tab=documents");
          await p.getByLabel("Upload pan card").waitFor(); await wait(2500);
          assert.ok(n >= 2, `requests: ${n}`);
          assert.equal(await p.locator("[role=alert]").count(), 0, "error shown although the retry worked");
        } finally {
          await p.context().close();
        }
      });

      await test("M2: a captcha-protected save isn't retried after a 503; the visitor sees 'temporarily unavailable'", { skip: captchaOn ? false : "needs the captcha (TEST_CAPTCHA=off)" }, async () => {
        const p = await newPage();
        try {
          let n = 0;
          await p.route("**/api/leads/callback", (r) => { n++; return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Our service is temporarily unavailable — please try again in a moment." }) }); });
          await p.goto(site.url + "/support");
          for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 600); await wait(40); } // scroll the form into view
          const f = p.locator("main form").last();
          await f.locator("input[name=name]").fill("No Retry"); await f.locator("input[name=phone]").fill("9200000107");
          await f.getByRole("button", { name: /Call me back/ }).click();
          await f.locator("#cb-err").filter({ hasText: /temporarily unavailable/ }).waitFor({ timeout: 20000 });
          await wait(7000); // longer than all four retry delays together (6.5 s)
          assert.equal(n, 1, `the request was sent ${n} times (its captcha token works only once)`);
        } finally {
          await p.context().close();
        }
      });

      await test("2.1: saves without a captcha (profile) are still retried after a 503", async () => {
        const p = await newPage();
        try {
          await siteLogin(p, "9200000108", "Retry Save", "/dashboard?tab=profile");
          let n = 0;
          await p.route("**/api/me/profile", (r) => (++n === 1 ? r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' }) : r.continue()));
          await p.fill("input[name=city]", "Indore"); await p.getByRole("button", { name: "Save personal details" }).click();
          await p.getByText("Personal details saved").waitFor({ timeout: 20000 });
          assert.equal(n, 2);
          assert.equal((await user("9200000108")).profile.city, "Indore");
        } finally {
          await p.context().close();
        }
      });

      await test("2.1: a slow upload (20 s) still succeeds — uploads get 120 s, not 15 s", async () => {
        const p = await newPage();
        try {
          await siteLogin(p, "9200000103", "Slow Upload", "/dashboard?tab=documents");
          await p.route("**/api/me/documents?*", async (r) => { if (r.request().method() === "POST") await wait(20000); await r.continue(); });
          await p.getByLabel("Upload pan card").setInputFiles({ name: "slow.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%slow\n") });
          await p.getByText("slow.pdf").waitFor({ timeout: 40000 });
          assert.equal(await p.locator("[role=alert]").count(), 0);
          const [{ n }] = await stack.sql("select count(*)::int as n from documents d join users u on u.id = d.customer_id where u.phone = '9200000103'");
          assert.equal(n, 1);
        } finally {
          await p.context().close();
        }
      });

      await test("FSA-05/FSA-06: when the server refuses a profile save, the stored value stays and a warning is shown", async () => {
        await stack.restartApi(); // fresh per-IP code limits
        const p = await newPage();
        try {
          await siteLogin(p, "9200000104", "Refused Save", "/dashboard?tab=profile");
          await p.fill("input[name=city]", "Mumbai"); await p.getByRole("button", { name: "Save personal details" }).click();
          await p.getByText("Personal details saved").waitFor();
          await p.getByText("Personal details saved").waitFor({ state: "hidden" }); // that toast has gone
          await p.route("**/api/me/profile", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Server says no" }) }));
          await p.fill("input[name=city]", "Nagpur"); await p.getByRole("button", { name: "Save personal details" }).click();
          await p.getByRole("alert").filter({ hasText: "Server says no" }).waitFor();
          assert.equal(await p.getByText("Personal details saved").isVisible(), false);
          // Phase 3.2: the profile is held in memory, not browser storage. Switch tabs (no reload): the form is rebuilt from
          // what the browser has stored, which must still be the saved value, not the refused one.
          const tab = (name) => p.locator("nav[aria-label='Dashboard sections'] button[aria-current='page']", { hasText: name });
          await p.getByRole("button", { name: "Overview", exact: true }).click();
          await tab("Overview").waitFor(); // the Overview tab is active…
          await p.locator("input[name=city]").waitFor({ state: "detached" }); // …and the profile form (with the typed value) is gone
          await p.getByRole("button", { name: "Personal details", exact: true }).click();
          await tab("Personal details").waitFor();
          await p.locator("input[name=city]").waitFor(); // the form is rebuilt from what the browser has stored
          const stored = await p.inputValue("input[name=city]");
          assert.equal(stored, "Mumbai", "the browser kept the refused value");
          await p.unroute("**/api/me/profile");
          await p.reload(); await p.locator("input[name=city]").waitFor();
          assert.equal(await p.inputValue("input[name=city]"), "Mumbai");
          assert.equal((await user("9200000104")).profile.city, "Mumbai");
        } finally {
          await p.context().close();
        }
      });

      await test("FSA-05: invalid values are caught in the form with the site's rules, before anything is sent", async () => {
        const p = await newPage();
        try {
          await siteLogin(p, "9200000105", "Form Rules", "/dashboard?tab=profile");
          let sent = 0;
          await p.route("**/api/me/profile", (r) => { sent++; return r.continue(); });
          await p.fill("input[name=email]", "a@b");
          await p.getByRole("button", { name: "Save personal details" }).click(); await wait(500);
          // type=email accepts "a@b"; the site's rule (same as the server's) refuses it
          await p.getByRole("alert").filter({ hasText: /valid email/ }).waitFor();
          assert.equal(sent, 0);
        } finally {
          await p.context().close();
        }
      });

      await test("F7: a search that found no offers doesn't break the dashboard", async () => {
        const p = await newPage();
        try {
          await siteLogin(p, "9200000106", "No Offers");
          // Phase 3.2: a logged-in customer's searches live on the server — record the no-offers search there.
          const token = await p.evaluate(() => localStorage.getItem("avodah.token"));
          const saved = await call("POST", "/me/activity/searches", { query: "?type=home&emp=salaried&amount=3500000&tenure=20&pincode=400001&income=1800000", type: "home", emp: "salaried", amount: 3500000, tenure: 20, income: 1800000, pincode: "400001", count: 0, bestRate: null }, token);
          assert.equal(saved.status, 201);
          await p.goto(site.url + "/dashboard"); await p.getByRole("heading", { level: 1 }).waitFor();
          assert.ok(await p.getByText("Best rate seen").count());
          await p.goto(site.url + "/dashboard?tab=searches");
          await p.getByText(/0 offers · best — ·/).waitFor();
          assert.deepEqual(p.errors, []);
        } finally {
          await p.context().close();
        }
      });

      await test("F5: a page whose code fails to load shows an error screen (after one automatic reload) and recovers", async () => {
        const p = await newPage();
        try {
          let loads = 0;
          p.on("load", () => loads++);
          await p.route("**/src/pages/Lenders.jsx*", (r) => r.abort());
          await p.goto(site.url + "/lenders");
          await p.getByRole("alert").filter({ hasText: "Something went wrong" }).waitFor({ timeout: 20000 });
          await wait(2000);
          assert.equal(loads, 2, `page loads: ${loads} (expected the first load plus one automatic reload)`);
          await p.unroute("**/src/pages/Lenders.jsx*");
          await p.getByRole("button", { name: "Reload" }).click();
          await p.getByRole("heading", { level: 1 }).filter({ hasNotText: "Something went wrong" }).waitFor({ timeout: 20000 });
          assert.equal(await p.getByText("Something went wrong").count(), 0);
        } finally {
          await p.context().close();
        }
      });
    }
  } finally {
    await within(browser?.close());
    await within(site?.close());
    await stack.stop();
    setTimeout(() => process.exit(), 3000).unref(); // last resort if a tool still holds the process open
  }
}
