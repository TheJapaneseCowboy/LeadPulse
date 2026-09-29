/**
 * Founders public counter (waitlist lambda) — pure view + drift guard.
 * The public "spots remaining" display and checkout's registration gate must
 * share one limit: a mismatch either advertises spots checkout refuses or
 * hides spots that exist.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { foundersRemaining, MAX_FOUNDERS } from "../lambda_src/waitlist/founders_view.mjs";
import { MAX_FOUNDERS as CHECKOUT_MAX } from "../lambda_src/checkout/founders.mjs";

test("MAX_FOUNDERS: waitlist view and checkout gate copies are identical", () => {
  assert.equal(MAX_FOUNDERS, CHECKOUT_MAX);
});

test("foundersRemaining: arithmetic and fail-closed edges", () => {
  assert.deepEqual(foundersRemaining({ slots_taken: 37 }), { remaining: 63, limit: 100 });
  assert.deepEqual(foundersRemaining({ slots_taken: 0 }),  { remaining: 100, limit: 100 });
  assert.deepEqual(foundersRemaining({ slots_taken: 100 }), { remaining: 0, limit: 100 });
  assert.deepEqual(foundersRemaining({ slots_taken: 140 }), { remaining: 0, limit: 100 }); // over-consumed never goes negative
  // default-full (product decision 2026-09-29): no counter data = nothing
  // consumed yet, so the card shows the full allotment.
  assert.deepEqual(foundersRemaining(undefined), { remaining: 100, limit: 100 });
  assert.deepEqual(foundersRemaining({}), { remaining: 100, limit: 100 });
  assert.deepEqual(foundersRemaining({ slots_taken: "junk" }), { remaining: 100, limit: 100 });
  assert.deepEqual(foundersRemaining({ slots_taken: -3 }), { remaining: 100, limit: 100 });
});
