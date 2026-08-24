/**
 * Twilio number release decision + REST helpers (pure, node builtins only —
 * tests/billing_cleanup.test.mjs).
 *
 * Why: every tenant number costs $1.15/mo forever, including trials that never
 * converted. A monthly EventBridge sweep (eventbridge.tf number_release rule)
 * releases numbers of tenants whose subscription is dead AND whose status has
 * been dead past a grace window.
 *
 * GRACE WINDOW (trial + GRACE_BUFFER_DAYS): a canceled customer who returns within the window
 * keeps nothing here — but her number has not been released yet, so support can
 * reactivate without a number change. After release the number returns to
 * Twilio's pool (Twilio quarantines before resale). We deliberately do NOT
 * recycle released numbers to other tenants: the old tenant's leads still text
 * and call that number, which would leak their messages into another
 * brokerage's conversation loop (privacy + TCPA hazard).
 *
 * NOTE: updated_at is bumped by ANY team write, so grace is measured from the
 * last write, not strictly from cancellation. Errs conservative (release is
 * delayed, never premature).
 */

// TRIAL_DAYS mirrors checkout/trial.mjs (lambdas zip per-directory, so the
// value is duplicated; tests/billing_cleanup.test.mjs asserts the two are
// equal — change one without the other and the suite fails).
export const TRIAL_DAYS = 28;
export const GRACE_BUFFER_DAYS = 7;
// INVARIANT: grace > trial. A trial canceled on day 1 keeps its number for the
// full trial length plus the buffer; a trial that expires unconverted (status
// flips to canceled at trial end) keeps it GRACE_BUFFER_DAYS beyond that. If
// TRIAL_DAYS changes, the sweep window moves with it automatically.
export const RELEASE_GRACE_MS = (TRIAL_DAYS + GRACE_BUFFER_DAYS) * 24 * 60 * 60 * 1000;
export const RELEASABLE_STATUSES = Object.freeze(["canceled", "incomplete_expired", "unpaid"]);

/** Pure eligibility verdict for one TEAM METADATA item. */
export function isReleaseEligible(team, nowMs = Date.now(), graceMs = RELEASE_GRACE_MS) {
  if (!team?.twilio_number_sid) return { release: false, reason: "no_number" };
  if (!RELEASABLE_STATUSES.includes(team.subscription_status)) return { release: false, reason: "subscription_live" };
  const lastWrite = Number(team.updated_at ?? 0);
  if (!lastWrite) return { release: false, reason: "no_timestamp" }; // fail-closed: never release blind
  if (nowMs - lastWrite < graceMs) return { release: false, reason: "in_grace" };
  return { release: true, reason: "eligible" };
}

/** Twilio REST endpoint for releasing an incoming phone number. */
export function releaseUrl(accountSid, numberSid) {
  return `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`;
}

/** 204 = released; 404 = already gone (idempotent success); anything else = failed. */
export function classifyReleaseResponse(status) {
  return status === 204 || status === 404 ? "done" : "failed";
}
