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

/** Subscription lifecycle event → subscription_status (null = unhandled). Event-type-only fallback. */
export function subscriptionStatusFor(eventType) {
  return {
    "customer.subscription.created": "active",
    "customer.subscription.updated": "active",
    "customer.subscription.deleted": "canceled",
    "invoice.payment_failed":        "past_due",
  }[eventType] ?? null;
}

/**
 * Stripe subscription.status → our subscription_status. Our vocabulary is
 * deliberately unchanged (active | past_due | canceled): ingest and the reply
 * gate check `=== "active"`, so "trialing" MUST stay "active".
 *   active, trialing            → active
 *   past_due, unpaid            → past_due   (unpaid = dunning exhausted but not canceled; keep gated as past_due
 *                                             — number_release treats it as releasable via RELEASABLE_STATUSES)
 *   paused                      → past_due   (trial ended with no payment method and
 *                                             trial_settings.end_behavior = pause: Stripe stops invoicing, so
 *                                             service stops; `updated` with status active arrives on resume)
 *   canceled, incomplete_expired→ canceled
 *   incomplete, other           → null (leave the stored status alone)
 */
export function statusFromStripeObject(objectStatus) {
  return {
    active: "active", trialing: "active",
    past_due: "past_due", unpaid: "past_due", paused: "past_due",
    canceled: "canceled", incomplete_expired: "canceled",
  }[objectStatus] ?? null;
}

/**
 * Status to store for a lifecycle event. `customer.subscription.updated`
 * previously mapped to "active" unconditionally — an `updated` carrying
 * status "canceled" (cancel_at_period_end reaching its end, or arriving after
 * `deleted`) resurrected a dead tenant. Now:
 *   subscription.created/updated → from data.object.status; the event-type map
 *                                   is the fallback ONLY when the payload carries
 *                                   no status at all. A status Stripe sends that
 *                                   we do not map (incomplete, a new state) is
 *                                   unhandled: the stored status is left alone
 *                                   instead of being overwritten with "active".
 *   subscription.deleted         → canceled (regardless of object status)
 *   invoice.payment_failed       → past_due
 */
export function subscriptionStatusForEvent(eventType, dataObject) {
  if (eventType === "customer.subscription.deleted") return "canceled";
  if (eventType === "invoice.payment_failed")        return "past_due";
  if (eventType === "customer.subscription.created" || eventType === "customer.subscription.updated") {
    const objectStatus = dataObject?.status;
    if (typeof objectStatus === "string" && objectStatus !== "") return statusFromStripeObject(objectStatus);
    return subscriptionStatusFor(eventType);
  }
  return null;
}

/**
 * Idempotency marker for a Stripe event id (Stripe retries for up to 3 days
 * and may deliver out of order). PK-only key family, 30-day TTL.
 */
export const STRIPE_EVENT_TTL_S = 30 * 86_400;
export function stripeEventDedupItem(eventId, nowMs = Date.now()) {
  if (!eventId) throw new Error("eventId required");
  return { PK: `STRIPEEVT#${eventId}`, SK: "EVENT", ts: nowMs, expires_at: Math.floor(nowMs / 1000) + STRIPE_EVENT_TTL_S };
}
export const STRIPE_EVENT_DEDUP_CONDITION = "attribute_not_exists(PK)";

/**
 * Ordering guard for status writes: only apply an event whose `created` is at
 * or after the last applied one, so a late-arriving stale `updated` cannot
 * overwrite a newer `deleted`. First write (no stored ts) always applies.
 *
 * Existence guard: the write requires the tenant row to exist. Stripe does
 * not order deliveries, so `customer.subscription.created` can arrive BEFORE
 * `checkout.session.completed`; an unconditional UpdateItem then created a
 * stub TEAM METADATA row (status only) and the real provisioning put, which
 * is conditional on attribute_not_exists(PK), was skipped: no team_id, plan,
 * max_agents or onboarding gate. The handler answers 5xx for a missing tenant
 * so Stripe retries after checkout provisioned it.
 */
export const SUBSCRIPTION_STATUS_CONDITION =
  "attribute_exists(PK) AND (attribute_not_exists(stripe_event_created) OR stripe_event_created <= :c)";

export function subscriptionStatusUpdateParams({ tableName, teamId, status, eventCreatedS, nowMs = Date.now(), trialEndS = null }) {
  if (!tableName || !teamId || !status) throw new Error("tableName, teamId, status required");
  // Stripe's trial_end (epoch seconds) is authoritative for the reminder pass;
  // a lifecycle event without one (or a non-numeric one) leaves the stored value alone.
  const te = Number(trialEndS);
  const withTrial = trialEndS !== null && trialEndS !== undefined && Number.isFinite(te) && te > 0;
  return {
    TableName:                 tableName,
    Key:                       { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression:          "SET subscription_status = :s, updated_at = :t, stripe_event_created = :c" + (withTrial ? ", trial_end = :te" : ""),
    ConditionExpression:       SUBSCRIPTION_STATUS_CONDITION,
    ExpressionAttributeValues: { ":s": status, ":t": nowMs, ":c": Number(eventCreatedS ?? 0), ...(withTrial ? { ":te": te * 1000 } : {}) },
  };
}

/**
 * Trial policy mirror of checkout/trial.mjs (per-Lambda zips;
 * tests/billing_trial.test.mjs drift-guards the values). Since 2026-10-19 every
 * plan is sold with a card on file and a PROVISIONAL trial; no plan is charged
 * at checkout, so NO_TRIAL_PLANS is empty and a Checkout Session completes as
 * "no_payment_required" for every plan.
 */
export const NO_TRIAL_PLANS = Object.freeze([]);
export const PROVISIONAL_TRIAL_DAYS = 20;
const DAY_MS = 86_400_000;
/** gsi1pk marker on TEAM METADATA while the tenant is inside the provisional period (dashboard reminder pass). */
export const BILLING_PROVISIONAL_GSI_PK = "BILLING#PROVISIONAL";

/**
 * Was the initial payment verified for this completed Checkout Session?
 *   paid                → yes, for every plan
 *   no_payment_required → yes for trial plans (card collected, charge at trial end)
 *   unpaid / anything   → no: do NOT provision, nothing is granted
 * Server-side, from Stripe's signed event: a browser redirect or session id
 * alone never unlocks access (onboarding/index.mjs re-checks the same field by
 * retrieving the session from Stripe).
 */
export function paymentVerified(session) {
  const status = session?.payment_status;
  if (status === "paid") return true;
  if (status === "no_payment_required") {
    const plan = String(session?.metadata?.plan ?? "").toLowerCase();
    return !NO_TRIAL_PLANS.includes(plan);
  }
  return false;
}

/** Idempotency guard for all tenant provisioning writes. */
export const TENANT_PROVISION_CONDITION = "attribute_not_exists(PK)";

/**
 * The TEAM#<id> METADATA item written on checkout.session.completed.
 * Deterministic PK/SK from session.metadata.team_id — a replayed event
 * targets the same item and is rejected by TENANT_PROVISION_CONDITION.
 * Returns null when team_id is missing (handler logs and skips).
 */
export function buildTenantMetadataItem(session, nowMs = Date.now(), { allowE2E = false } = {}) {
  const teamId = session?.metadata?.team_id;
  if (!teamId) return null;
  const plan = session.metadata?.plan ?? "solo";
  // E2E tenants (Playwright against dev, e2e/): a real Stripe TEST checkout,
  // but the tenant is SIMULATED — no Twilio number, no carrier or CRM traffic,
  // registration simulated. Honoured only when the caller says the environment
  // allows it (never prod); a stray flag in prod provisions a normal tenant.
  const e2e = allowE2E && session.metadata?.e2e === "true";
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
    // Trial policy (2026-10-19): provisional period until registration approval.
    // trial_end is what Stripe computed from trial_period_days (same clock, set
    // here so the reminder pass needs no Stripe read); lifecycle events re-sync it.
    billing_phase:          "provisional",
    trial_end:              nowMs + PROVISIONAL_TRIAL_DAYS * DAY_MS,
    gsi1pk:                 BILLING_PROVISIONAL_GSI_PK,
    gsi1sk:                 new Date(nowMs).toISOString(),
    ...(e2e ? { simulated: true, e2e: true } : {}),
  };
}

/** True when this completed session is an E2E (simulated) purchase and the environment allows it. */
export function isE2ESession(session, environment) {
  return String(environment ?? "") !== "prod" && session?.metadata?.e2e === "true";
}
