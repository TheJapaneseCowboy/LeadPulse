import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyCancelResponse, cancellationIntent, parseIntent,
} from "../lambda_src/billing_cleanup/stripe_cancel.mjs";

// Guaranteed cancellation: the consumer must be idempotent (at-least-once
// delivery) and must keep retrying anything transient or fixable.

// ── classifyCancelResponse ────────────────────────────────────────────────────
test("200 → done (canceled now)", () => {
  assert.equal(classifyCancelResponse(200, "{}"), "done");
});
test("404 → done (subscription gone / never in this account-mode)", () => {
  assert.equal(classifyCancelResponse(404, '{"error":{"code":"resource_missing"}}'), "done");
});
test("400 'already canceled' → done (idempotent redelivery)", () => {
  assert.equal(classifyCancelResponse(400, '{"error":{"message":"This subscription has been canceled."}}'), "done");
  assert.equal(classifyCancelResponse(400, "subscription CANCELLED previously"), "done");
});
test("401/403 → retry (wrong key is fixable — redrive after secret update)", () => {
  assert.equal(classifyCancelResponse(401, '{"error":"invalid api key"}'), "retry");
  assert.equal(classifyCancelResponse(403, ""), "retry");
});
test("429 and 5xx → retry (rate limit / outage)", () => {
  assert.equal(classifyCancelResponse(429, ""), "retry");
  assert.equal(classifyCancelResponse(500, ""), "retry");
  assert.equal(classifyCancelResponse(503, ""), "retry");
});
test("unknown 400 → retry (do not silently swallow new failure modes)", () => {
  assert.equal(classifyCancelResponse(400, '{"error":{"message":"parameter unknown"}}'), "retry");
});

// ── intent shape / parsing ────────────────────────────────────────────────────
test("cancellationIntent round-trips through parseIntent", () => {
  const i = cancellationIntent("t1", "sub_123", "2026-07-07T00:00:00.000Z");
  assert.deepEqual(parseIntent(JSON.stringify(i)), {
    kind: "stripe_subscription_cancel",
    team_id: "t1", subscription_id: "sub_123",
    requested_at: "2026-07-07T00:00:00.000Z",
  });
});
test("cancellationIntent refuses incomplete input (no half-intents in the queue)", () => {
  assert.throws(() => cancellationIntent("t1", null), /required/);
  assert.throws(() => cancellationIntent("", "sub_1"), /required/);
});
test("parseIntent rejects poison messages instead of throwing", () => {
  assert.equal(parseIntent("not json"), null);
  assert.equal(parseIntent('{"kind":"other"}'), null);
  assert.equal(parseIntent('{"kind":"stripe_subscription_cancel"}'), null); // missing ids
});
