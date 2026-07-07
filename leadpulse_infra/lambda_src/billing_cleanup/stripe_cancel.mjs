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

/** Parse + validate an SQS message body. Returns intent or null (poison). */
export function parseIntent(body) {
  try {
    const m = JSON.parse(body);
    if (m?.kind !== "stripe_subscription_cancel") return null;
    if (!m.subscription_id || !m.team_id) return null;
    return m;
  } catch { return null; }
}
