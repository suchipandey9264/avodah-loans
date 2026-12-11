// Run: node --test src/lib/demo.test.js
// OTP_DEMO_CONTACTS parsing: the only contacts demo login may cover when the database isn't local.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDemoContacts } from "./demo.js";

const INVALID = /not a 10-digit mobile number or an email address/;

test("valid phones and emails are normalised exactly as /auth/otp normalises them", () => {
  const { contacts, error } = parseDemoContacts(" 9876504001 ,Demo.Tester@Example.COM,  qa@example.in ");
  assert.equal(error, null);
  assert.deepEqual([...contacts].sort(), ["9876504001", "demo.tester@example.com", "qa@example.in"]);
});

test("a missing, empty or blank allowlist is refused", () => {
  for (const raw of [undefined, null, "", "   ", ",", " , , "]) assert.equal(parseDemoContacts(raw).error, "OTP_DEMO_CONTACTS is empty", String(raw));
});

test("any invalid entry refuses the whole list — no partial or look-alike numbers, no empty slots", () => {
  for (const raw of [
    "98765", "98765040011", "+91 98765 04001", "+919876504001", "098765 04001", "1234567890", "9876 504001",
    "demo@", "@example.com", "demo.tester@example", "9876504001,", "9876504001,,qa@example.in", "9876504001 qa@example.in", "9876504001;9876504002",
  ]) {
    const r = parseDemoContacts(raw);
    assert.match(r.error ?? "", INVALID, raw);
    assert.equal(r.contacts.size, 0, raw);
  }
});

test("the error never repeats an entry", () => {
  const { error } = parseDemoContacts("9876504001, secret.person@example.com, 98765");
  assert.doesNotMatch(error, /9876504001|secret\.person|98765/);
});

test("matching is exact: only the listed values are in the set", () => {
  const { contacts } = parseDemoContacts("9876504001,demo.tester@example.com");
  for (const v of ["987650400", "98765040011", "9876504002", "demo.tester@example.co", "xdemo.tester@example.com", "Demo.Tester@Example.com"]) {
    assert.equal(contacts.has(v), false, v);
  }
  assert.ok(contacts.has("9876504001") && contacts.has("demo.tester@example.com"));
});
