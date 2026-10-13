/**
 * Pure onboarding profile helpers (KAN-29) — node builtins only, unit-testable
 * in CI and bundled with index.mjs (pattern: ./token.mjs, ai/filter.mjs,
 * ingest/security.mjs).
 *
 * Owns the /v1/onboarding/complete input contract (exact error codes the SPA
 * relies on), E.164 normalization (Twilio requires it — and broker_phone is
 * reused downstream by the routing solo-broker handoff and the ai escalation
 * SMS, which also need E.164), and the welcome-SMS composition.
 */

export const MIN_PASSWORD_LEN = 12;

/** Best-effort E.164 (US default) — Twilio requires it. Idempotent on +… input. */
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

/**
 * Validate + normalize the /complete submission. Checks run in the SAME order
 * with the SAME error codes index.mjs historically returned:
 *   invalid_email → missing_name → invalid_phone → weak_password.
 * On success returns the normalized fields plus phoneE164 — the value stored
 * as broker_phone so every downstream SMS send (escalation, solo-broker
 * claim) gets a dialable number.
 */
export function validateProfile({ email, name, phone, password } = {}) {
  const mail = String(email || "").trim().toLowerCase();
  const nm   = String(name  || "").trim();
  const ph   = String(phone || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail))    return { ok: false, error: "invalid_email" };
  if (!nm)                                          return { ok: false, error: "missing_name" };
  if (ph.replace(/\D/g, "").length < 10)            return { ok: false, error: "invalid_phone" };
  // Full pool policy, checked BEFORE any Cognito call (a late
  // InvalidPasswordException would strand a half-created user — 2026-08-18 UAT):
  // >=12 chars, at least one lowercase, one uppercase, one digit.
  const pw = String(password || "");
  if (pw.length < MIN_PASSWORD_LEN || !/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/[0-9]/.test(pw))
    return { ok: false, error: "weak_password" };

  return { ok: true, email: mail, name: nm, phone: ph, phoneE164: toE164(ph) };
}

/** Welcome SMS body — first name only, with the required opt-out notice. */
export function welcomeSmsBody(name) {
  return `Welcome to AppointmentTurn${name ? ", " + name.split(" ")[0] : ""}! Your account is ready. Reply STOP to opt out.`;
}

/**
 * FROM number for the welcome SMS: the platform's own AppointmentTurn number
 * (twilio secret `platform_number`) — it is a PLATFORM → customer message and
 * must go out from the platform's registered sender. The tenant's freshly
 * bought number is NOT a fallback: its A2P registration is not approved yet
 * (sms_provider.mjs would refuse it as sender_not_approved anyway), and a
 * platform message from an unapproved customer number is exactly the traffic
 * the carriers filter. No platform number → null → the SMS is skipped and the
 * welcome e-mail (stripe_webhook) carries the message instead.
 */
export function welcomeSmsFrom(twilioSecret = {}, team = {}) {
  void team; // kept for call-site compatibility; the tenant number is never used here
  return twilioSecret?.platform_number || null;
}
