/**
 * Lead-texting activation — pure, node builtins only (tests/activation.test.mjs).
 *
 * The product distinguishes PAID ACCESS (a verified Stripe payment unlocks the
 * dashboard and setup) from PERMISSION TO TEXT LEADS. Nobody flips a switch:
 * activation is DERIVED, on every request, from facts the backend already
 * stores. The same facts gate the senders (sms_provider.mjs senderApprovalReason)
 * and FUB enrollment (fub_lead_worker intake_rules.mjs isSenderApproved), so a
 * green checkbox here can never grant a send the carriers would refuse.
 *
 * Required for `lead_texting_active`:
 *   paid         subscription_status === "active"           (stripe_webhook)
 *   account      onboarding_complete === true               (onboarding)
 *   fub          fub_auth_method set                        (fub_oauth_callback / api key)
 *   sources      at least one fub_intake_source or tag      (PUT /v1/config/fub-intake)
 *   agents       at least one agent on the roster           (POST /v1/agents | import)
 *   registration a2p_status === "live"                      (registration poller)
 *   sender       messaging_service_sid + twilio_number set  (attach_number step)
 * Setup and registration review may complete in either order; this reads the
 * union of what is true now.
 */
export const REQUIRED_STEPS = Object.freeze(["paid", "account", "fub", "sources", "agents", "registration", "sender"]);

const LABELS = Object.freeze({
  paid:         "Payment",
  account:      "Account",
  fub:          "Connect Follow Up Boss",
  sources:      "Choose lead sources",
  agents:       "Add your agents",
  registration: "Business texting registration",
  sender:       "Texting number",
});

/** Solo plan: one seat, the broker takes the handoffs (no roster required). */
export function isSoloPlan(team) {
  return typeof team?.plan === "string" && team.plan.trim().toLowerCase() === "solo";   // strings only: ["solo"] must not coerce
}

/** True when the tenant's own sender is carrier-approved (same rule as the senders). */
export function isSenderApproved(team) {
  return team?.a2p_status === "live" && typeof team?.messaging_service_sid === "string" && team.messaging_service_sid.length > 0
    && typeof team?.twilio_number === "string" && team.twilio_number.length > 0;
}

/**
 * registrationDetail: what to tell the broker about the registration step.
 * item = the REGISTRATION row (publicRegistration shape or raw), or null.
 */
export function registrationDetail(team, item) {
  if (team?.a2p_status === "live") return { state: "live", action: null };
  const status = item?.status ?? null;
  if (status === "in_review") return { state: "in_review", action: "Carrier review in progress. Nothing to do; this usually takes a few business days." };
  if (status === "rejected")  return { state: "rejected", action: item?.rejection?.reason ? `Rejected: ${item.rejection.reason} Correct and resubmit.` : "Rejected. Correct the details and resubmit." };
  if (status === "error")     return { state: "error", action: "Registration hit a provider error. Retry from the registration card; support has the diagnostics." };
  if (status === "draft")     return { state: "draft", action: "Finish and submit your business texting registration." };
  return { state: "not_started", action: "Submit your business texting registration." };
}

/**
 * Derive the activation state.
 *   team          TEAM#/METADATA item
 *   agentsCount   number of roster agents
 *   rules         { sources, tags } (intake_rules.mjs currentRules)
 *   registration  REGISTRATION row or null
 */
export function activationState({ team, agentsCount = 0, rules = { sources: [], tags: [] }, registration = null } = {}) {
  const reg = registrationDetail(team, registration);
  const done = {
    paid:         team?.subscription_status === "active",
    account:      team?.onboarding_complete === true,
    // Simulated tenants (dev simulator / Playwright E2E) read as CRM-connected:
    // the worker and crm_sync capture CRM traffic instead of calling FUB.
    fub:          (typeof team?.fub_auth_method === "string" && team.fub_auth_method.length > 0) || team?.simulated === true,
    sources:      (rules?.sources?.length ?? 0) + (rules?.tags?.length ?? 0) > 0,
    // Solo plan: the broker is the agent. Routing already treats an empty roster
    // that way (routing/handoff.mjs SOLO_BROKER), so the step is done by plan;
    // every other plan needs a roster row. A Solo tenant that does add an agent
    // is still done.
    agents:       Number(agentsCount) > 0 || isSoloPlan(team),
    registration: reg.state === "live",
    sender:       isSenderApproved(team),
  };
  const steps = REQUIRED_STEPS.map((key) => ({
    key, label: LABELS[key], done: done[key] === true,
    ...(key === "registration" ? { state: reg.state, action: reg.action } : {}),
  }));
  const missing = steps.filter((s) => !s.done).map((s) => s.key);
  const next = steps.find((s) => !s.done) ?? null;
  const blocked_by_review = !done.registration && (reg.state === "in_review");
  return {
    lead_texting_active: missing.length === 0,
    missing,
    next: next ? { key: next.key, label: next.label, action: next.action ?? null } : null,
    waiting_on_carrier: blocked_by_review && missing.every((k) => k === "registration" || k === "sender"),
    steps,
  };
}
