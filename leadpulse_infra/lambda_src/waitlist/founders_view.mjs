/**
 * Founders-counter public view (pure — node builtins only, unit-tested).
 *
 * MAX_FOUNDERS mirrors checkout/founders.mjs (per-lambda zip duplication,
 * drift-guarded in tests/waitlist_founders_view.test.mjs). The public counter
 * and the checkout gate MUST agree or the site advertises spots checkout
 * refuses (or vice versa).
 */
export const MAX_FOUNDERS = 100;

/** COUNTER item -> public payload. Fail-closed: missing item = 0 remaining. */
export function foundersRemaining(counterItem, limit = MAX_FOUNDERS) {
  const taken = Number(counterItem?.slots_taken);
  if (!Number.isFinite(taken) || taken < 0) return { remaining: 0, limit };
  return { remaining: Math.max(0, limit - taken), limit };
}
