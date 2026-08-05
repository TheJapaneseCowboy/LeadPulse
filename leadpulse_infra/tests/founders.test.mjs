import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  signFounderToken, verifyFounderToken, normalizeEmail,
  founderRecordKey, grantRecordKey, reservationKey, reservationItem, founderRecord,
  MAX_FOUNDERS, COUNTER_KEY, RESERVATION_TTL_S,
} from "../lambda_src/checkout/founders.mjs";

// KAN-70: founders program — non-transferable signed links, slot record keys,
// and the drift guard between the checkout and stripe_webhook module copies.

const SECRET = "unit-test-jwt-key";
const NOW = 1_770_000_000;
const tok = (over = {}) => signFounderToken({ e: "Agent@Example.com", exp: NOW + 3600, ...over }, SECRET);

// ── Token: the only thing a recipient holds ──────────────────────────────────
test("round-trip: valid token → normalized email", () => {
  assert.deepEqual(verifyFounderToken(tok(), SECRET, NOW), { email: "agent@example.com" });
});
test("expired token → null (boundary inclusive)", () => {
  assert.equal(verifyFounderToken(tok({ exp: NOW }), SECRET, NOW), null);
  assert.equal(verifyFounderToken(tok({ exp: NOW - 1 }), SECRET, NOW), null);
});
test("missing exp → null (tokens must not live forever)", () => {
  const t = signFounderToken({ e: "a@b.co" }, SECRET);
  assert.equal(verifyFounderToken(t, SECRET, NOW), null);
});
test("tampered email → null (cannot re-point a friend's link at yourself)", () => {
  const [h, , s] = tok().split(".");
  const forged = Buffer.from(JSON.stringify({ e: "friend@example.com", exp: NOW + 3600 })).toString("base64url");
  assert.equal(verifyFounderToken(`${h}.${forged}.${s}`, SECRET, NOW), null);
});
test("wrong secret / malformed / empty → null, never throws", () => {
  assert.equal(verifyFounderToken(tok(), "other-key", NOW), null);
  for (const bad of ["", "a.b", "a.b.c.d", null, undefined, "..."])
    assert.equal(verifyFounderToken(bad, SECRET, NOW), null);
  assert.equal(verifyFounderToken(tok(), "", NOW), null); // no secret → fail closed
});
test("token with invalid email payload → null", () => {
  assert.equal(verifyFounderToken(signFounderToken({ e: "not-an-email", exp: NOW + 9 }, SECRET), SECRET, NOW), null);
});

// ── Email normalization (grant/lookup keys must be canonical) ────────────────
test("normalizeEmail lowercases, trims, validates", () => {
  assert.equal(normalizeEmail("  Agent@Example.COM "), "agent@example.com");
  assert.equal(normalizeEmail("nope"), null);
  assert.equal(normalizeEmail(""), null);
  assert.equal(normalizeEmail(undefined), null);
});

// ── Record keys / shapes ──────────────────────────────────────────────────────
test("keys are email-scoped and mutually distinct", () => {
  assert.deepEqual(founderRecordKey("a@b.co"), { PK: "SYS#FOUNDER#a@b.co", SK: "FOUNDER" });
  assert.deepEqual(grantRecordKey("a@b.co"), { PK: "SYS#FOUNDER_GRANT#a@b.co", SK: "GRANT" });
  assert.deepEqual(reservationKey("a@b.co"), { PK: "SYS#FOUNDERS", SK: "RES#a@b.co" });
  assert.deepEqual(COUNTER_KEY, { PK: "SYS#FOUNDERS", SK: "COUNTER" });
  assert.equal(MAX_FOUNDERS, 100); // 100 public + 1 reserved manual grant = 101 founders
});
test("reservation carries a TTL backstop slightly beyond the Stripe session hour", () => {
  const r = reservationItem("a@b.co", NOW);
  assert.equal(r.expires_at, NOW + RESERVATION_TTL_S);
  assert.ok(RESERVATION_TTL_S > 3600 && RESERVATION_TTL_S <= 7200);
});
test("founderRecord captures number, grant type, and timestamp", () => {
  const r = founderRecord("a@b.co", 7, "waitlist_first50", "2026-07-06T00:00:00.000Z");
  assert.deepEqual(r, {
    PK: "SYS#FOUNDER#a@b.co", SK: "FOUNDER", email: "a@b.co",
    founder_number: 7, founder_grant: "waitlist_first50",
    granted_at: "2026-07-06T00:00:00.000Z",
  });
});

// ── Drift guard: stripe_webhook carries a byte-identical copy ────────────────
// Lambdas are zipped per-directory, so the module is duplicated (same precedent
// as consent.mjs). A drifted copy is a silent split-brain — fail the build.
test("checkout/founders.mjs and stripe_webhook/founders.mjs are identical", () => {
  const a = readFileSync(new URL("../lambda_src/checkout/founders.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/stripe_webhook/founders.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
