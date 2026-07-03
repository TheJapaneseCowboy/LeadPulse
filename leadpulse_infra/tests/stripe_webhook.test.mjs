import { test } from "node:test";
import assert from "node:assert/strict";
import {
  verifyStripeSignature, signStripePayload,
  subscriptionStatusFor, buildTenantMetadataItem,
  PLAN_MAX_AGENTS, TENANT_PROVISION_CONDITION,
} from "../lambda_src/stripe_webhook/verify.mjs";

// KAN-66: the payment boundary — Stripe signature verification, subscription
// lifecycle mapping, and the provisioning item whose conditional put makes
// replayed webhook events idempotent.

const SECRET  = "whsec_unit_test_secret";
const PAYLOAD = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });

// ── Stripe-Signature verification ─────────────────────────────────────────────
test("signature: accepts a correctly signed payload", () => {
  const header = signStripePayload(PAYLOAD, SECRET, 1_700_000_000);
  assert.equal(verifyStripeSignature(PAYLOAD, header, SECRET), true);
});
test("signature: rejects the wrong signing secret", () => {
  const header = signStripePayload(PAYLOAD, "whsec_other", 1_700_000_000);
  assert.equal(verifyStripeSignature(PAYLOAD, header, SECRET), false);
});
test("signature: rejects a tampered payload", () => {
  const header = signStripePayload(PAYLOAD, SECRET, 1_700_000_000);
  assert.equal(verifyStripeSignature(PAYLOAD + " ", header, SECRET), false);
});
test("signature: rejects a tampered timestamp (t is part of the signed input)", () => {
  const header = signStripePayload(PAYLOAD, SECRET, 1_700_000_000)
    .replace("t=1700000000", "t=1700009999");
  assert.equal(verifyStripeSignature(PAYLOAD, header, SECRET), false);
});
test("signature: rejects missing / malformed headers without throwing", () => {
  assert.equal(verifyStripeSignature(PAYLOAD, "", SECRET), false);
  assert.equal(verifyStripeSignature(PAYLOAD, undefined, SECRET), false);
  assert.equal(verifyStripeSignature(PAYLOAD, "t=123", SECRET), false);          // no v1
  assert.equal(verifyStripeSignature(PAYLOAD, "v1=abc", SECRET), false);         // no t
  assert.equal(verifyStripeSignature(PAYLOAD, "not-a-sig-header", SECRET), false);
  assert.equal(verifyStripeSignature(PAYLOAD, "t=123,v1=deadbeef", SECRET), false); // wrong length
});
test("signature: fails closed on missing secret or non-string payload", () => {
  const header = signStripePayload(PAYLOAD, SECRET);
  assert.equal(verifyStripeSignature(PAYLOAD, header, ""), false);
  assert.equal(verifyStripeSignature(undefined, header, SECRET), false);
});
test("signature: tolerates extra scheme parts (v0=...) like Stripe sends", () => {
  const header = signStripePayload(PAYLOAD, SECRET, 1_700_000_000) + ",v0=ignored";
  assert.equal(verifyStripeSignature(PAYLOAD, header, SECRET), true);
});

// ── Subscription lifecycle event → status ─────────────────────────────────────
test("lifecycle events map to the correct subscription_status", () => {
  assert.equal(subscriptionStatusFor("customer.subscription.created"), "active");
  assert.equal(subscriptionStatusFor("customer.subscription.updated"), "active");
  assert.equal(subscriptionStatusFor("customer.subscription.deleted"), "canceled");
  assert.equal(subscriptionStatusFor("invoice.payment_failed"),        "past_due");
});
test("unhandled event types map to null (handler acks 200 'unhandled')", () => {
  assert.equal(subscriptionStatusFor("invoice.paid"), null);
  assert.equal(subscriptionStatusFor(""), null);
  assert.equal(subscriptionStatusFor(undefined), null);
});

// ── Tenant provisioning (checkout.session.completed) ─────────────────────────
const session = (plan) => ({
  customer: "cus_123",
  subscription: "sub_456",
  metadata: { team_id: "t1", ...(plan ? { plan } : {}) },
});

test("provisioning item: plan → max_agents mapping for every plan", () => {
  assert.equal(buildTenantMetadataItem(session("solo"), 5).max_agents, 1);
  assert.equal(buildTenantMetadataItem(session("team"), 5).max_agents, 10);
  assert.equal(buildTenantMetadataItem(session("brokerage"), 5).max_agents, 50);
  assert.deepEqual(PLAN_MAX_AGENTS, { solo: 1, team: 10, brokerage: 50 });
});
test("provisioning item: unknown or missing plan falls back to solo limits", () => {
  assert.equal(buildTenantMetadataItem(session("enterprise"), 5).max_agents, 1);
  const noPlan = buildTenantMetadataItem(session(null), 5);
  assert.equal(noPlan.plan, "solo");
  assert.equal(noPlan.max_agents, 1);
});
test("provisioning item: full shape written on checkout completion", () => {
  const item = buildTenantMetadataItem(session("team"), 1_000);
  assert.deepEqual(item, {
    PK: "TEAM#t1", SK: "METADATA",
    team_id: "t1",
    stripe_customer_id: "cus_123",
    stripe_subscription_id: "sub_456",
    subscription_status: "active",
    onboarding_complete: false,
    plan: "team", max_agents: 10,
    ai_persona_name: "Sarah",
    created_at: 1_000, updated_at: 1_000,
  });
});
test("provisioning item: missing team_id → null (handler logs and skips)", () => {
  assert.equal(buildTenantMetadataItem({ metadata: {} }, 5), null);
  assert.equal(buildTenantMetadataItem({}, 5), null);
  assert.equal(buildTenantMetadataItem(undefined, 5), null);
});

// ── Replayed event idempotency ────────────────────────────────────────────────
test("replay: a replayed event derives the identical PK/SK, so the conditional put no-ops", () => {
  const first  = buildTenantMetadataItem(session("team"), 1_000);
  const replay = buildTenantMetadataItem(session("team"), 9_999); // later replay
  assert.equal(first.PK, replay.PK);
  assert.equal(first.SK, replay.SK);
  // The guard itself is part of the contract: without attribute_not_exists a
  // replay would overwrite live subscription_status back to "active".
  assert.equal(TENANT_PROVISION_CONDITION, "attribute_not_exists(PK)");
});
