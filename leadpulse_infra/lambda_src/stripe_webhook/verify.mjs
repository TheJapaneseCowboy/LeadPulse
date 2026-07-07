/**
 * Pure Stripe webhook helpers (KAN-66) — node builtins only, unit-testable.
 *
 * Extracted from index.mjs so the payment boundary is covered by
 * tests/stripe_webhook.test.mjs without any AWS SDK / twilio imports:
 *   - Stripe-Signature header verification (t=...,v1=... scheme)
 *   - subscription lifecycle event → subscription_status mapping
 *   - plan → max_agents mapping + the tenant METADATA item written on
 *     checkout.session.completed
 *
 * Replay idempotency contract: provisioning writes use
 * `ConditionExpression: TENANT_PROVISION_CONDITION` so a replayed
 * checkout.session.completed event is a no-op (ConditionalCheckFailed),
 * never a double-provision.
 */
import crypto from "node:crypto";

/** Verify Stripe's `Stripe-Signature: t=<ts>,v1=<hmac>` header. Fail-closed. */
export function verifyStripeSignature(payload, sigHeader, secret) {
  if (typeof payload !== "string" || !sigHeader || !secret) return false;
  const parts = Object.fromEntries(
    String(sigHeader).split(",").map(p => p.split("=").map(s => s?.trim()))
  );
  if (!parts.t || !parts.v1) return false;
  const hmac = crypto.createHmac("sha256", secret)
                     .update(`${parts.t}.${payload}`).digest("hex");
  const a = Buffer.from(hmac);
  const b = Buffer.from(parts.v1);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Test-helper-friendly signer (same scheme Stripe uses). */
export function signStripePayload(payload, secret, ts = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${v1}`;
}

export const PLAN_MAX_AGENTS = { solo: 1, team: 10, brokerage: 50 };

/** Subscription lifecycle event → subscription_status (null = unhandled). */
export function subscriptionStatusFor(eventType) {
  return {
    "customer.subscription.created": "active",
    "customer.subscription.updated": "active",
    "customer.subscription.deleted": "canceled",
    "invoice.payment_failed":        "past_due",
  }[eventType] ?? null;
}

/** Idempotency guard for all tenant provisioning writes. */
export const TENANT_PROVISION_CONDITION = "attribute_not_exists(PK)";

/**
 * The TEAM#<id> METADATA item written on checkout.session.completed.
 * Deterministic PK/SK from session.metadata.team_id — a replayed event
 * targets the same item and is rejected by TENANT_PROVISION_CONDITION.
 * Returns null when team_id is missing (handler logs and skips).
 */
export function buildTenantMetadataItem(session, nowMs = Date.now()) {
  const teamId = session?.metadata?.team_id;
  if (!teamId) return null;
  const plan = session.metadata?.plan ?? "solo";
  return {
    PK:                     `TEAM#${teamId}`,
    SK:                     "METADATA",
    team_id:                teamId,
    stripe_customer_id:     session.customer,
    stripe_subscription_id: session.subscription,
    subscription_status:    "active",
    onboarding_complete:    false,   // gate: cleared by /v1/onboarding/complete
    plan,
    max_agents:             PLAN_MAX_AGENTS[plan] ?? 1,
    ai_persona_name:        "Sarah",
    created_at:             nowMs,
    updated_at:             nowMs,
  };
}
