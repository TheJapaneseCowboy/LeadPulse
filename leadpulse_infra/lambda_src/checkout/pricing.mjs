/**
 * Purchase correctness — pure, node builtins only (tests/pilot_self_serve.test.mjs).
 *
 * checkout/index.mjs retrieves the Stripe Price behind the configured price id
 * and refuses to open a Checkout Session unless it is exactly what the public
 * site sells. A wrong price in the prices secret (the old $697 Team price, a
 * test-mode id in prod, an archived price, a yearly interval) must fail closed
 * with 503 price_misconfigured BEFORE anyone is charged — never charge first
 * and refund later.
 *
 * Amounts are the public list prices in cents; a plan absent from
 * EXPECTED_AMOUNTS is only checked for shape (active, recurring, monthly, USD).
 */
export const EXPECTED_AMOUNTS = Object.freeze({
  team: 49_700, // $497/month Team plan, charged at checkout, no trial
});

export const PRICE_REQUIREMENTS = Object.freeze({ currency: "usd", interval: "month", interval_count: 1 });

/**
 * Validate a Stripe Price object for a plan.
 * Returns { ok: true } or { ok: false, reason, detail } (reason is log/API safe).
 */
export function validatePrice(price, plan, { livemode = null } = {}) {
  if (!price || typeof price !== "object") return { ok: false, reason: "price_missing", detail: "no price object" };
  if (price.active !== true) return { ok: false, reason: "price_inactive", detail: `price ${price.id ?? "?"} is not active` };
  if (price.type !== "recurring" || !price.recurring) return { ok: false, reason: "price_not_recurring", detail: `price ${price.id ?? "?"} is not a subscription price` };
  if (price.recurring.interval !== PRICE_REQUIREMENTS.interval || Number(price.recurring.interval_count ?? 1) !== PRICE_REQUIREMENTS.interval_count) {
    return { ok: false, reason: "price_interval", detail: `expected monthly, got ${price.recurring.interval_count ?? 1} ${price.recurring.interval}` };
  }
  if (String(price.currency ?? "").toLowerCase() !== PRICE_REQUIREMENTS.currency) return { ok: false, reason: "price_currency", detail: `expected usd, got ${price.currency}` };
  if (livemode !== null && price.livemode !== livemode) return { ok: false, reason: "price_mode", detail: `price livemode=${price.livemode}, key livemode=${livemode}` };
  const expected = EXPECTED_AMOUNTS[String(plan ?? "").toLowerCase()];
  if (expected != null && Number(price.unit_amount) !== expected) {
    return { ok: false, reason: "price_amount", detail: `expected ${expected} cents for ${plan}, got ${price.unit_amount}` };
  }
  return { ok: true };
}

/** Whether a Stripe secret key is a live-mode key (sk_live_ / rk_live_). */
export function keyIsLive(secretKey) {
  return /^(sk|rk)_live_/.test(String(secretKey ?? ""));
}
