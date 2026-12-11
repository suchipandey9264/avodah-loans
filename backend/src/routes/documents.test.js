// Run: node --test src/routes/documents.test.js
import assert from "node:assert/strict";
import test from "node:test";
import { cleanName, sniff, storedName } from "./documents.js";

test("sniff detects file type from content, not the name", () => {
  assert.equal(sniff(Buffer.from("%PDF-1.7\n")), "application/pdf");
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), "image/png");
  assert.equal(sniff(Buffer.from("<html><script>")), null);
  assert.equal(sniff(Buffer.from("")), null);
});

test("cleanName strips folders and unsafe characters", () => {
  assert.equal(cleanName("C:\\fakepath\\pan card.pdf"), "pan card.pdf");
  assert.equal(cleanName('../../a"<b>.pdf'), "a__b_.pdf");
  assert.equal(cleanName(""), "document");
  assert.equal(cleanName("x".repeat(200) + ".pdf").length, 120);
  assert.ok(cleanName("x".repeat(200) + ".pdf").endsWith(".pdf"));
});

test("storedName makes the extension match the detected type (SEC-09)", () => {
  assert.equal(storedName("x.html", "application/pdf"), "x.pdf");
  assert.equal(storedName("", "application/pdf"), "document.pdf");
  assert.equal(storedName("scan", "image/png"), "scan.png");
  assert.equal(storedName("pan.PDF", "application/pdf"), "pan.PDF");
  assert.equal(storedName("photo.jpeg", "image/jpeg"), "photo.jpeg");
  assert.equal(storedName("photo.jpg", "image/jpeg"), "photo.jpg");
  assert.equal(storedName("photo.png", "image/jpeg"), "photo.jpg");
  assert.equal(storedName(".pdf", "image/png"), "document.png");
  const long = storedName("x".repeat(200) + ".exe", "application/pdf");
  assert.ok(long.length <= 120 && long.endsWith(".pdf"));
});
