/**
 * Founders-counter public view (pure — node builtins only, unit-tested).
 *
 * MAX_FOUNDERS mirrors checkout/founders.mjs (per-lambda zip duplication,
 * drift-guarded in tests/waitlist_founders_view.test.mjs). The public counter
 * and the checkout gate MUST agree or the site advertises spots checkout
 * refuses (or vice versa).
 */
export const MAX_FOUNDERS = 100;

/**
 * COUNTER item -> public payload.
 * A missing item / attribute means nothing has been consumed yet, so the
 * default display is the FULL allotment (100 of 100) — per product decision
 * 2026-09-29. Invalid or negative values clamp to 0 taken for the same
 * reason. The count only drops as founder registrations consume slots
 * (founders.mjs increments slots_taken). Infra ERRORS are still fail-closed —
 * the handler returns {remaining:0,limit:0} and the card hides.
 */
export function foundersRemaining(counterItem, limit = MAX_FOUNDERS) {
  const raw = Number(counterItem?.slots_taken);
  const taken = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return { remaining: Math.max(0, limit - taken), limit };
}
