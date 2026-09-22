/**
 * Pure Stripe-cancellation response classifier — node builtins only, testable.
 *
 * The billing_cleanup consumer must be IDEMPOTENT: the same cancellation intent
 * may be delivered multiple times (SQS at-least-once, plus the dashboard's
 * immediate attempt usually succeeds first). Anything that means "this
 * subscription is not billing anymore" is DONE; anything transient or
 * fixable (wrong key, rate limit, outage) is RETRY so SQS redelivers.
 */

/** @returns "done" | "retry" */
export function classifyCancelResponse(status, bodyText = "") {
  if (status === 200) return "done";                     // canceled now
  const body = String(bodyText ?? "").toLowerCase();
  if (status === 404) return "done";                     // no such subscription (gone / other-mode id)
  if (status === 400 && (body.includes("canceled") || body.includes("cancelled")))
    return "done";                                       // already canceled earlier
  // 401/403 (key mismatch — fix secret, message redrives), 429, 5xx, anything else:
  return "retry";
}

/** Shape of the durable intent message the dashboard enqueues before purging. */
export function cancellationIntent(teamId, subId, nowIso = new Date().toISOString()) {
  if (!teamId || !subId) throw new Error("teamId and subId required");
  return { kind: "stripe_subscription_cancel", team_id: teamId, subscription_id: subId, requested_at: nowIso };
}

/**
 * Durable Twilio number-release intent (launch hardening): account deletion
 * purges TEAM METADATA, so the monthly sweep can never see the number again —
 * without this intent every deleted tenant's number leaked at $1.15/mo forever.
 */
export function numberReleaseIntent(teamId, numberSid, nowIso = new Date().toISOString()) {
  if (!teamId || !numberSid) throw new Error("teamId and numberSid required");
  return { kind: "twilio_number_release", team_id: teamId, number_sid: numberSid, requested_at: nowIso };
}

export const INTENT_KINDS = Object.freeze(["stripe_subscription_cancel", "twilio_number_release"]);

/** Parse + validate an SQS message body. Returns intent or null (poison). */
export function parseIntent(body) {
  try {
    const m = JSON.parse(body);
    if (!m?.team_id) return null;
    if (m.kind === "stripe_subscription_cancel") return m.subscription_id ? m : null;
    if (m.kind === "twilio_number_release")      return m.number_sid      ? m : null;
    return null;
  } catch { return null; }
}
