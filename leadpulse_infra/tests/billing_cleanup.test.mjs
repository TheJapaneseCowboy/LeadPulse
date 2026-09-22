import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyCancelResponse, cancellationIntent, parseIntent, numberReleaseIntent, INTENT_KINDS,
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

// ── Number release sweep (monthly cost hygiene) ──────────────────────────────
import { isReleaseEligible, releaseUrl, classifyReleaseResponse, RELEASE_GRACE_MS, RELEASABLE_STATUSES, TRIAL_DAYS, GRACE_BUFFER_DAYS }
  from "../lambda_src/billing_cleanup/number_release.mjs";
import { TRIAL_DAYS as CHECKOUT_TRIAL_DAYS } from "../lambda_src/checkout/trial.mjs";

// Drift guard: trial length is defined once per zip (checkout sets Stripe's
// trial_period_days; billing_cleanup derives the release grace). MUST match.
test("TRIAL_DAYS: checkout and number-release copies are identical", () => {
  assert.equal(TRIAL_DAYS, CHECKOUT_TRIAL_DAYS);
});

// Invariant: the sweep can never fire inside a trial window — grace strictly
// exceeds the trial length and moves automatically when TRIAL_DAYS changes.
test("release grace strictly exceeds the trial length", () => {
  assert.ok(RELEASE_GRACE_MS > TRIAL_DAYS * 86400_000);
  assert.equal(RELEASE_GRACE_MS, (TRIAL_DAYS + GRACE_BUFFER_DAYS) * 86400_000);
  assert.ok(GRACE_BUFFER_DAYS > 0);
});

// Trial-user protection, both paths:
test("active trial is NEVER released; day-1-canceled trial survives its full trial window", () => {
  const now = 1_700_000_000_000;
  const base = { twilio_number_sid: "PN123", twilio_number: "+15550001111" };
  // still trialing — arbitrarily stale timestamp, still protected
  assert.equal(isReleaseEligible({ ...base, subscription_status: "trialing", updated_at: 1 }, now).reason, "subscription_live");
  // canceled on day 1: at what would have been trial end (day 28), still in grace
  const canceledDay1 = { ...base, subscription_status: "canceled", updated_at: now - TRIAL_DAYS * 86400_000 };
  assert.equal(isReleaseEligible(canceledDay1, now).reason, "in_grace");
  // only past trial + buffer does it release
  const pastWindow = { ...base, subscription_status: "canceled", updated_at: now - RELEASE_GRACE_MS - 1 };
  assert.equal(isReleaseEligible(pastWindow, now).release, true);
});

test("isReleaseEligible: only dead subscriptions past grace release", () => {
  const now = 1_700_000_000_000;
  const base = { twilio_number_sid: "PN123", twilio_number: "+15550001111", subscription_status: "canceled" };
  assert.deepEqual(isReleaseEligible({ ...base, updated_at: now - RELEASE_GRACE_MS - 1 }, now), { release: true, reason: "eligible" });
  assert.equal(isReleaseEligible({ ...base, updated_at: now - RELEASE_GRACE_MS + 60_000 }, now).reason, "in_grace");
  for (const st of ["active", "trialing", "past_due"])
    assert.equal(isReleaseEligible({ ...base, subscription_status: st, updated_at: 1 }, now).reason, "subscription_live");
  for (const st of RELEASABLE_STATUSES)
    assert.equal(isReleaseEligible({ ...base, subscription_status: st, updated_at: now - RELEASE_GRACE_MS - 1 }, now).release, true);
  assert.equal(isReleaseEligible({ subscription_status: "canceled", updated_at: 1 }, now).reason, "no_number");
  assert.equal(isReleaseEligible({ ...base }, now).reason, "no_timestamp");
});

test("releaseUrl + classifyReleaseResponse", () => {
  assert.equal(releaseUrl("AC1", "PN2"), "https://api.twilio.com/2010-04-01/Accounts/AC1/IncomingPhoneNumbers/PN2.json");
  assert.equal(classifyReleaseResponse(204), "done");
  assert.equal(classifyReleaseResponse(404), "done"); // already released — idempotent
  assert.equal(classifyReleaseResponse(401), "failed");
  assert.equal(classifyReleaseResponse(500), "failed");
});

// ── Twilio number release on account delete (launch hardening) ──────────────
test("numberReleaseIntent round-trips through parseIntent", () => {
  const i = numberReleaseIntent("t1", "PN123", "2026-09-22T00:00:00.000Z");
  assert.deepEqual(parseIntent(JSON.stringify(i)), {
    kind: "twilio_number_release", team_id: "t1", number_sid: "PN123", requested_at: "2026-09-22T00:00:00.000Z",
  });
  assert.ok(INTENT_KINDS.includes("twilio_number_release"));
});
test("numberReleaseIntent refuses incomplete input; parseIntent rejects a release without a sid", () => {
  assert.throws(() => numberReleaseIntent("t1", null), /required/);
  assert.equal(parseIntent('{"kind":"twilio_number_release","team_id":"t1"}'), null);
  assert.equal(parseIntent('{"kind":"twilio_number_release","number_sid":"PN1"}'), null); // no team
});
test("parseIntent still accepts the Stripe cancel shape unchanged", () => {
  assert.deepEqual(parseIntent('{"kind":"stripe_subscription_cancel","team_id":"t1","subscription_id":"sub_1"}'),
    { kind: "stripe_subscription_cancel", team_id: "t1", subscription_id: "sub_1" });
});
