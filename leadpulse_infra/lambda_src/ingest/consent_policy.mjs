/**
 * Per-source consent policy registry (KAN-62) — node builtins only, pure.
 *
 * Ingest used to trust the caller's `opted_in` boolean from anyone holding the
 * HMAC secret. This module closes that gap: every lead source must have a
 * REGISTERED policy before its leads can flow, and the policy says what
 * consent evidence the source must supply:
 *
 *   proof_required / form_capture   — capture points the tenant controls (own
 *     website forms). The lead MUST carry the verbatim consent language and
 *     the URL where it was shown; consent_ip is stored when present.
 *     (buildConsentRecord already persists these fields — KAN-25.)
 *
 *   proof_required / provider_event — FUB genuine inbound inquiries. The
 *     provenance gate (KAN-13) has already verified the person is a genuine
 *     inbound inquiry; the proof is the re-fetched provider event reference
 *     (FUB person id), stored as inbound_event_ref on the consent record.
 *
 *   documented_basis — portal sources (Zillow, Facebook) that cannot pass
 *     proof through their webhooks. They map to a documented consent_basis
 *     and MUST stay `enabled: false` until their provider terms are reviewed
 *     and the basis is signed off. Flipping `enabled` is the review artifact.
 *
 * Leads from sources with no registered policy are rejected (default-deny).
 * The verdict is pure data; the handlers own logging + response codes.
 */

export const PROOF_REQUIRED = "proof_required";
export const DOCUMENTED_BASIS = "documented_basis";

export const CONSENT_SOURCE_POLICIES = Object.freeze({
  // Tenant-controlled website forms — PEWC captured at the form itself.
  website: Object.freeze({
    mode: PROOF_REQUIRED,
    proofKind: "form_capture",
    basis: "website_form_opt_in",
    enabled: true,
  }),
  // Public demo page (code/website/demo.html → ingest demoHandler): the
  // visitor enters their OWN number and ticks the verbatim consent text; the
  // record carries that text, the page URL and the source IP. Accepted only
  // for tenants flagged demo_public (ingest/demo.mjs).
  demo: Object.freeze({
    mode: PROOF_REQUIRED,
    proofKind: "form_capture",
    basis: "demo_page_opt_in",
    enabled: true,
  }),
  // FUB genuine inbound inquiries (post provenance gate, KAN-13).
  fub: Object.freeze({
    mode: PROOF_REQUIRED,
    proofKind: "provider_event",
    basis: "fub_inbound_inquiry",
    enabled: true,
  }),
  // Portal sources: documented-basis, DISABLED pending provider terms review
  // (KAN-62). Do not flip `enabled` without recording the review outcome.
  zillow: Object.freeze({
    mode: DOCUMENTED_BASIS,
    basis: "portal_inquiry_zillow",
    enabled: false,
  }),
  facebook: Object.freeze({
    mode: DOCUMENTED_BASIS,
    basis: "portal_lead_form_facebook",
    enabled: false,
  }),
});

/** Same normalization the consent record's source_key uses (KAN-25). */
export function normalizeSource(source) {
  return String(source ?? "").trim().toLowerCase();
}

/** Registry lookup by normalized source name; null when unregistered. */
export function getConsentPolicy(source, registry = CONSENT_SOURCE_POLICIES) {
  return registry[normalizeSource(source)] ?? null;
}

const nonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

/**
 * Decide whether a lead's source + consent evidence clears its policy.
 *
 *   evaluateSourceConsent(source, { verbatim, url, ip, eventRef }) →
 *     { allow: true,  basis, proof }                    proof: what to persist
 *   | { allow: false, reason, missing? }
 *
 * reasons: "unregistered_source" — no policy registered (default-deny)
 *          "source_disabled"     — registered but not enabled (e.g. portal
 *                                  terms review still pending)
 *          "missing_proof"       — proof-required source without its evidence
 *                                  (`missing` lists the absent fields)
 */
export function evaluateSourceConsent(source, evidence = {}, registry = CONSENT_SOURCE_POLICIES) {
  const policy = getConsentPolicy(source, registry);
  if (!policy) return { allow: false, reason: "unregistered_source" };
  if (policy.enabled !== true) return { allow: false, reason: "source_disabled" };

  if (policy.mode === PROOF_REQUIRED) {
    if (policy.proofKind === "provider_event") {
      const ref = evidence.eventRef == null ? "" : String(evidence.eventRef).trim();
      if (!ref) return { allow: false, reason: "missing_proof", missing: ["event_ref"] };
      return { allow: true, basis: policy.basis, proof: { eventRef: ref } };
    }
    // form_capture: verbatim consent text AND the URL it was shown at are
    // both mandatory (AC: "missing verbatim/URL fields are rejected").
    const missing = [];
    if (!nonEmptyString(evidence.verbatim)) missing.push("consent_text");
    if (!nonEmptyString(evidence.url)) missing.push("consent_url");
    if (missing.length) return { allow: false, reason: "missing_proof", missing };
    return {
      allow: true,
      basis: policy.basis,
      proof: {
        verbatim: evidence.verbatim,
        url: evidence.url,
        ip: nonEmptyString(evidence.ip) ? evidence.ip : null,
      },
    };
  }

  // documented_basis: no proof travels with the lead; the reviewed provider
  // terms are the basis, and the consent record carries that basis verbatim.
  return { allow: true, basis: policy.basis, proof: null };
}
