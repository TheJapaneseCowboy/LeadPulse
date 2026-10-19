/**
 * Pure billing/config route helpers (KAN-65) — node builtins only, testable.
 *
 * Backs the three previously routed-but-unhandled dashboard routes (Gap
 * Analysis D2): GET /v1/billing, POST /v1/billing, PUT /v1/config/crm.
 * The handler does I/O only; shapes and validation live here.
 */

/** Billing summary exposed to the broker — no Stripe IDs leak to the client. */
export function buildBillingSummary(meta = {}) {
  return {
    plan:                meta.plan ?? "solo",
    subscription_status: meta.subscription_status ?? "unknown",
    max_agents:          meta.max_agents ?? 1,
    founder:             meta.founder === true,
    founder_number:      meta.founder_number ?? null,
    created_at:          meta.created_at ?? null,
    // Trial policy (2026-10-19): "provisional" until registration approval,
    // "trial" for the 7 days after it, "paid" once the first charge has run.
    billing_phase:       typeof meta.billing_phase === "string" && meta.billing_phase !== "" ? meta.billing_phase : null,
    trial_end:           Number.isFinite(Number(meta.trial_end)) && meta.trial_end !== null && meta.trial_end !== undefined ? Number(meta.trial_end) : null,
    // Stripe Billing Portal (POST /v1/billing) works only with a customer id.
    portal_available:    Boolean(meta.stripe_customer_id),
  };
}

/** Form body for POST https://api.stripe.com/v1/billing_portal/sessions */
export function portalSessionForm(customerId, returnUrl) {
  if (!customerId || !returnUrl) throw new Error("customerId and returnUrl required");
  return new URLSearchParams({ customer: customerId, return_url: returnUrl }).toString();
}

// Must match the adapter keys in crm_sync/index.mjs (crm_type ?? follow_up_boss).
export const CRM_TYPES = Object.freeze(["follow_up_boss", "sierra", "kvcore"]);

/** Validate PUT /v1/config/crm body. Returns {ok,crm_type} | {ok:false,error}. */
export function validateCrmConfig(body) {
  const t = body?.crm_type;
  if (typeof t !== "string" || !CRM_TYPES.includes(t)) {
    return { ok: false, error: `crm_type must be one of: ${CRM_TYPES.join(", ")}` };
  }
  return { ok: true, crm_type: t };
}
