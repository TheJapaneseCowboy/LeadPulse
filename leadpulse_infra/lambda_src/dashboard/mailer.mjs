/**
 * Resend mailer (KAN-74 follow-up) — SES production access was denied, so app
 * transactional email goes through Resend's HTTP API (free tier: 100/day,
 * 3k/month — upgrade trigger: dashboard shows ~80 sends/day).
 *
 * Design:
 *   - buildMailPayload() is pure (node builtins only) and unit-tested.
 *   - sendMail() is a thin fetch wrapper that NEVER throws — email is always
 *     best-effort in this codebase; a failed send must not break SMS flows.
 *   - From is a monitored mailbox with Reply-To support@ (SES best practice we
 *     keep regardless of provider: never no-reply@).
 *
 * Suppression: callers must check SYS#SUPPRESS#<email> before sending (the
 * bounce/complaint suppression table outlives the SES→Resend move; Resend's
 * bounce webhook feeds it in a follow-up release).
 *
 * NOTE: fub_oauth_init/ and fub_api_setup/ carry byte-identical copies of this
 * module (lambdas are zipped per-directory; same duplication precedent as
 * consent.mjs / founders.mjs / suppression.mjs). tests/mailer.test.mjs
 * drift-guards all copies.
 */

export const RESEND_URL = "https://api.resend.com/emails";
export const MAIL_FROM = "AppointmentTurn <notifications@appointmentturn.com>";
export const MAIL_REPLY_TO = "support@appointmentturn.com";

/** Pure: assemble a Resend /emails payload. Throws on missing essentials. */
export function buildMailPayload({ to, subject, text = null, html = null, from = MAIL_FROM, replyTo = MAIL_REPLY_TO } = {}) {
  if (!to || !subject || (!text && !html)) throw new Error("buildMailPayload: to, subject and text/html are required");
  const payload = { from, to: [to], subject, reply_to: replyTo };
  if (text) payload.text = text;
  if (html) payload.html = html;
  return payload;
}

/** POST to Resend. Returns { ok, status, id, error } — never throws. */
export async function sendMail(payload, apiKey) {
  if (!apiKey) return { ok: false, status: 0, id: null, error: "resend api key unavailable" };
  try {
    const r = await fetch(RESEND_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, id: body.id ?? null, error: r.ok ? null : (body.message ?? `send failed (${r.status})`) };
  } catch (e) {
    return { ok: false, status: 0, id: null, error: e.message };
  }
}
