/**
 * Pure missed-call default template (KAN-61) — node builtins only, unit-testable.
 *
 * MVP basic scope: ONE default template, rendered with the tenant's brokerage
 * identity, with a graceful fallback when the metadata is missing. No per-tenant
 * customization, no UI — explicitly deferred to the V1 enhanced scope (KAN-59).
 *
 * First contact to a caller appends the standard opt-out disclosure via the
 * existing appendOptOutDisclosure helper (local drift-guarded copy of
 * lambda_src/ai/comms.mjs — same precedent as founders.mjs / consent.mjs:
 * lambdas are zipped per-directory).
 */
import { appendOptOutDisclosure } from "./comms.mjs";

export const DEFAULT_MISSED_CALL_TEMPLATE =
  "Sorry we missed your call — this is {brokerage}'s assistant. How can I help with your home search?";

/** Missing/blank brokerage metadata → still a coherent, compliant message. */
export const MISSED_CALL_FALLBACK_TEXT =
  "Sorry we missed your call! How can I help with your home search?";

export function renderMissedCallText(brokerageName) {
  const name = String(brokerageName ?? "").trim();
  if (!name) return MISSED_CALL_FALLBACK_TEXT;
  return DEFAULT_MISSED_CALL_TEMPLATE.replaceAll("{brokerage}", name);
}

/**
 * The full outbound SMS body. First contact carries the opt-out disclosure
 * (KAN-61 / A2P 10DLC). The brokerage identity already lives inside the
 * rendered template, so the disclosure is appended WITHOUT a second
 * "— {brokerage}." brand (appendOptOutDisclosure's `who` slot stays empty).
 */
export function buildMissedCallSms({ brokerageName, isFirstContact = true } = {}) {
  const text = renderMissedCallText(brokerageName);
  return isFirstContact ? appendOptOutDisclosure(text, null) : text;
}
