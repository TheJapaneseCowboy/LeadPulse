/**
 * Single source of truth for the free-trial length (pure — node builtins only).
 *
 * Coupled consumers — change TRIAL_DAYS and ALL of these move together:
 *   1. checkout/index.mjs  → Stripe subscription_data.trial_period_days
 *   2. billing_cleanup/number_release.mjs → TRIAL_DAYS copy (per-lambda zip
 *      duplication precedent; tests/billing_cleanup.test.mjs drift-guards the
 *      two values byte-for-byte) — the number-release grace period is DERIVED
 *      from it, so the sweep can never release a number inside a trial window.
 *   3. Site copy advertises "7-day free trial" (grep-checked at review time).
 *
 * Per-plan override: the Team pilot ($497/mo, month-to-month) is paid from
 * day one — no trial (team.html says "Month-to-month, cancel any time" and
 * never "free trial"; tests/pricing_team_cta.test.mjs pins that). Solo and
 * Brokerage keep TRIAL_DAYS. 0 means "omit trial_period_days" at checkout.
 */
export const TRIAL_DAYS = 7;

export const NO_TRIAL_PLANS = Object.freeze(["team"]);

/** Trial length for a plan: 0 for the paid-from-day-one Team pilot, TRIAL_DAYS otherwise. */
export function trialDaysFor(plan) {
  return NO_TRIAL_PLANS.includes(String(plan ?? "").toLowerCase()) ? 0 : TRIAL_DAYS;
}
