/**
 * Pure SES bounce/complaint suppression helpers (KAN-74) — node builtins only.
 *
 * SES best practice (docs: ses/latest/dg/success-metrics.html): a hard-bounced
 * address must be removed immediately and never mailed again; an address that
 * complains ("Mark as spam") must stop receiving mail. This module implements
 * the record shapes and event parsing; the ses_events handler writes
 * SYS#SUPPRESS#<email> rows and every sender checks them before SendEmail.
 *
 * Records (main table):
 *   SYS#SUPPRESS#<email> / SUPPRESS  { email, reason: "bounce"|"complaint",
 *                                      suppressed_at }
 *   No TTL — hard bounces are permanent by definition, and re-mailing a
 *   complainer is a reputation cost we never pay. Un-suppress is manual.
 *
 * Event formats: config-set SNS destinations publish the EVENT format
 * ({ eventType: "Bounce", ... }); identity-level notifications use
 * { notificationType: "Bounce", ... }. Both carry identical bounce/complaint
 * payload shapes, so this module accepts either key.
 *
 * NOTE: ai/ carries its own byte-identical copy (lambdas are zipped
 * per-directory; same duplication precedent as consent.mjs / founders.mjs).
 * tests/ses_suppression.test.mjs drift-guards both copies.
 */

export function normalizeEmail(email) {
  const e = String(email ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Canonical suppression key. Caller must pass a normalized email. */
export function suppressionKey(email) {
  return { PK: `SYS#SUPPRESS#${email}`, SK: "SUPPRESS" };
}

export function suppressionItem(email, reason, nowIso = new Date().toISOString()) {
  return {
    ...suppressionKey(email),
    email,
    reason, // "bounce" | "complaint"
    suppressed_at: nowIso,
  };
}

/**
 * SES message → [{ email, reason }] to suppress. Never throws.
 *  - Permanent (hard) bounce → suppress each bounced recipient.
 *  - Transient (soft) bounce → [] (SES retries those itself).
 *  - Complaint → suppress each complained recipient.
 */
export function extractSuppressions(msg) {
  try {
    const type = msg?.eventType ?? msg?.notificationType;
    let emails = [], reason = null;
    if (type === "Bounce" && msg.bounce?.bounceType === "Permanent") {
      emails = (msg.bounce.bouncedRecipients ?? []).map((r) => normalizeEmail(r?.emailAddress));
      reason = "bounce";
    } else if (type === "Complaint") {
      emails = (msg.complaint?.complainedRecipients ?? []).map((r) => normalizeEmail(r?.emailAddress));
      reason = "complaint";
    }
    return [...new Set(emails.filter(Boolean))].map((email) => ({ email, reason }));
  } catch {
    return [];
  }
}

/** Lambda SNS event → parsed SES message objects; malformed records skipped. */
export function parseSnsRecords(event) {
  const out = [];
  for (const r of event?.Records ?? []) {
    try {
      const m = JSON.parse(r?.Sns?.Message ?? "");
      if (m && typeof m === "object") out.push(m);
    } catch { /* skip malformed */ }
  }
  return out;
}
