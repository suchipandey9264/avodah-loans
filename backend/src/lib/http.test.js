// Run: node --test src/lib/http.test.js
// Compatibility check for allowedMethods (FSA-15): it reads Express 5 router internals, so an Express/router upgrade
// that changes them must fail here rather than silently turn every 405 into a 404.
import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { allowedMethods } from "./http.js";

const noop = (_req, _res, next) => next();
const app = express();
app.use(noop); // middleware on every path
app.use("/api", noop); // like the rate limiter
app.get("/api/health", noop);
const auth = express.Router();
auth.post("/otp", noop);
auth.get("/me", noop);
app.use("/api/auth", auth);
const activity = express.Router();
activity.get("/me/activity", noop).put("/me/activity", noop).delete("/me/activity", noop);
activity.post("/me/activity/merge", noop);
activity.post("/me/activity/:list", noop).delete("/me/activity/:list", noop);
app.use("/api", activity);
const documents = express.Router();
documents.get("/me/documents/:id", noop).delete("/me/documents/:id", noop);
app.use("/api", documents);

const allow = (path) => allowedMethods(app.router, path);

test("routes on the app itself and in mounted routers; GET adds HEAD", () => {
  assert.deepEqual(allow("/api/health"), ["GET", "HEAD"]);
  assert.deepEqual(allow("/api/auth/otp"), ["POST"]);
  assert.deepEqual(allow("/api/auth/me"), ["GET", "HEAD"]);
});

test("route parameters, several methods on one path, and paths matched by more than one route", () => {
  assert.deepEqual(allow("/api/me/documents/123e4567-e89b-12d3-a456-426614174000"), ["DELETE", "GET", "HEAD"]);
  assert.deepEqual(allow("/api/me/activity"), ["DELETE", "GET", "HEAD", "PUT"]);
  assert.deepEqual(allow("/api/me/activity/merge"), ["DELETE", "POST"]); // merge (POST) + :list (POST, DELETE)
  assert.deepEqual(allow("/api/me/activity/searches"), ["DELETE", "POST"]);
});

test("same matching rules as Express routing: trailing slash and letter case", () => {
  assert.deepEqual(allow("/api/auth/otp/"), ["POST"]);
  assert.deepEqual(allow("/API/Auth/OTP"), ["POST"]);
});

test("unknown paths, prefixes of real paths and middleware-only paths have no methods", () => {
  for (const p of ["/api/nope", "/api/auth/nope", "/api/me", "/api/me/documents/1/x", "/api", "/", "/elsewhere"]) assert.deepEqual(allow(p), [], p);
});
