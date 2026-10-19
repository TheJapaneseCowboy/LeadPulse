/**
 * Trial policy (pure — node builtins only). Decided by Karoly 2026-10-19:
 *
 *   Every plan (Solo, Team, Brokerage) is sold with a card on file and a
 *   7-day free trial whose clock starts when the tenant's business texting
 *   registration (A2P 10DLC) is approved — the first moment the product can
 *   text a lead. Until then the subscription sits in a PROVISIONAL trial of
 *   PROVISIONAL_TRIAL_DAYS. A tenant that never submits its registration is
 *   charged when the provisional period ends, then monthly.
 *
 * Where each number is used:
 *   PROVISIONAL_TRIAL_DAYS → checkout/index.mjs subscription_data.trial_period_days
 *                            (the only trial Stripe knows about at purchase)
 *   TRIAL_DAYS             → dashboard/billing_trial.mjs: on approval the dashboard
 *                            moves Stripe's trial_end to now + TRIAL_DAYS
 *   SUBMIT_EXTENSION_DAYS  → dashboard/billing_trial.mjs: a submission inside the
 *                            provisional period extends trial_end to at least
 *                            now + SUBMIT_EXTENSION_DAYS (carrier review + trial)
 *
 * Per-Lambda zips duplicate the constants (stripe_webhook/verify.mjs,
 * dashboard/billing_trial.mjs, billing_cleanup/number_release.mjs);
 * tests/billing_trial.test.mjs and tests/billing_cleanup.test.mjs drift-guard
 * them. Site copy is grep-checked in tests/pricing_team_cta.test.mjs.
 */
export const TRIAL_DAYS = 7;
export const PROVISIONAL_TRIAL_DAYS = 20;
export const SUBMIT_EXTENSION_DAYS = 14;

/** Plans sold without any trial. Empty since 2026-10-19 (kept for the webhook's payment gate shape). */
export const NO_TRIAL_PLANS = Object.freeze([]);

/** Trial length Stripe is given at checkout: the provisional period, for every plan with a trial. */
export function trialDaysFor(plan) {
  return NO_TRIAL_PLANS.includes(String(plan ?? "").toLowerCase()) ? 0 : PROVISIONAL_TRIAL_DAYS;
}
