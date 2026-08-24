/**
 * Single source of truth for the free-trial length (pure — node builtins only).
 *
 * Coupled consumers — change TRIAL_DAYS and ALL of these move together:
 *   1. checkout/index.mjs  → Stripe subscription_data.trial_period_days
 *   2. billing_cleanup/number_release.mjs → TRIAL_DAYS copy (per-lambda zip
 *      duplication precedent; tests/billing_cleanup.test.mjs drift-guards the
 *      two values byte-for-byte) — the number-release grace period is DERIVED
 *      from it, so the sweep can never release a number inside a trial window.
 *   3. Site copy advertises "28-day free trial" (grep-checked at review time).
 */
export const TRIAL_DAYS = 28;
