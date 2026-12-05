import assert from "node:assert/strict";
import { test } from "node:test";
import { EMAIL_RE, email, parse, profilePatch, verifyBody } from "./validate.js";

const ms = (fn) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };

test("SEC-01: a crafted 98 KB email is rejected in milliseconds", () => {
  const evil = "a@" + "a.".repeat(48900) + "@"; // took 7–18 s with the old pattern
  let ok;
  const took = ms(() => (ok = email.safeParse(evil).success));
  assert.equal(ok, false);
  assert.ok(took < 50, `took ${took} ms`);
});

test("SEC-01: the pattern itself stays linear on crafted 254-character input", () => {
  for (const s of ["a@" + "a.".repeat(125) + "@", "a@" + ".".repeat(250) + "!", "a".repeat(250) + "@x", "a@" + "a".repeat(250)]) {
    const took = ms(() => EMAIL_RE.test(s));
    assert.ok(took < 5, `${s.slice(0, 12)}… took ${took} ms`);
  }
});

test("email: normal addresses pass (lower-cased), malformed ones fail", () => {
  for (const [input, out] of [["name@example.com", "name@example.com"], [" A.b+c@Mail.Co.In ", "a.b+c@mail.co.in"]]) {
    assert.equal(email.parse(input), out);
  }
  for (const bad of ["a@b", "a@b..cc", "a@@b.cc", "a b@c.dd", "@b.cc", "a@.cc", "a@b.c", "x".repeat(250) + "@ab.cd"]) {
    assert.equal(email.safeParse(bad).success, false, bad.slice(0, 30));
  }
});

test("SEC-03/SEC-06: profile accepts only the website's own fields", () => {
  const personal = { name: "Asha Rao", dob: "1990-05-01", gender: "Female", marital: "Single", pan: "abcde1234f", phone: "", email: "", whatsappPref: "Yes", address: "12 MG Road", city: "Pune", pincode: "411001", residence: "Rented", residenceYears: "1–3 years" };
  assert.equal(profilePatch.parse(personal).pan, "ABCDE1234F"); // FSA-08: normalised
  const employment = { emp: "salaried", employment: { company: "Infosys", monthlySalary: "80000", officePincode: "560001", officialEmail: "Me@Infosys.com", existingEmi: "0", updatedAt: Date.now() } };
  assert.equal(profilePatch.parse(employment).employment.officialEmail, "me@infosys.com");
  for (const field of ["aadhaarLast4", "alternatePhone", "state", "permanentAddress", "role_id", "kycStatus"]) {
    const r = profilePatch.safeParse({ [field]: "x" });
    assert.equal(r.success, false, field);
    assert.match(r.error.issues[0].message, /can't be changed/);
  }
  assert.equal(profilePatch.safeParse({ employment: { k1: "x" } }).success, false); // no free-form nested data
});

test("FSA-07: profile formats are checked; empty values clear a field", () => {
  for (const bad of [{ dob: "not-a-date" }, { dob: "2099-01-01" }, { phone: "abc" }, { gender: "Robot" }, { employment: { officialEmail: "nope" } }, { employment: { monthlySalary: "-5" } }]) {
    assert.equal(profilePatch.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(profilePatch.safeParse({ pan: "", city: null, dob: "" }).success, true);
});

test("FSA-07: impossible dates of birth (2024-02-31) are refused", () => {
  assert.equal(profilePatch.safeParse({ dob: "2024-02-31" }).success, false);
  assert.equal(profilePatch.safeParse({ dob: "2000-02-29" }).success, true);
});

test("FSA-09: optional fields report the real rule's message, not 'Invalid input'", () => {
  const msg = (schema, data) => { try { parse(schema, data); return "accepted"; } catch (e) { return e.message; } };
  assert.equal(msg(verifyBody, { otp: "123456", name: "A".repeat(81) }), "Name is too long");
  assert.equal(msg(profilePatch, { email: "a".repeat(300) + "@x.com" }), "Enter a valid email address");
  assert.equal(msg(profilePatch, { gender: "Robot" }), "Choose a gender from the list");
  assert.equal(msg(profilePatch, { pan: "ABC123" }), "PAN format: ABCDE1234F");
});

test("FSA-03/FSA-09: login name follows the name rule; a missing code says so", () => {
  assert.equal(verifyBody.safeParse({ otp: "123456", name: "<b>Hacker</b> 123" }).success, false);
  assert.equal(verifyBody.safeParse({ otp: "123456" }).success, true);
  assert.equal(verifyBody.safeParse({}).error.issues[0].message, "Enter the 6-digit code");
});
