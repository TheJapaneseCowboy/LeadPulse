/**
 * Outbound SMS delivery tracking — pure, dependency-free, byte-copied into
 * every Lambda that sends SMS (ai, routing, escalation, nurture, outbox_flush,
 * onboarding, missed_call; drift-guarded in tests/delivery_status.test.mjs).
 *
 * Twilio only reports carrier outcomes (e.g. 30034 "carrier filtered") through
 * a per-message statusCallback. Without one a filtered text looks "sent" in
 * every timeline. Every real send therefore carries the callback URL, and the
 * ingest Lambda (POST /v1/webhook/twilio/status) records the outcome on the
 * message's CONV row via the SID#<sid> lookup item written next to it.
 *
 * Product code is identical in dev and prod: the callback host comes from
 * API_BASE_URL (set only in non-prod stacks); prod falls back to its literal.
 */

export const PROD_API_BASE_URL    = "https://api.appointmentturn.com";
export const STATUS_CALLBACK_PATH = "/v1/webhook/twilio/status";

export const DELIVERY_LOOKUP_SK    = "DELIVERY";
export const DELIVERY_LOOKUP_TTL_S = 7 * 86_400;

/** Absolute statusCallback URL for this stack (trailing slashes trimmed; prod default). */
export function statusCallbackUrl(baseUrl) {
  const base = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : PROD_API_BASE_URL;
  return `${base.replace(/\/+$/, "")}${STATUS_CALLBACK_PATH}`;
}

/** The Twilio create() payload with the statusCallback attached (never overwritten by the caller). */
export function withStatusCallback(m, baseUrl) {
  return { ...(m ?? {}), statusCallback: statusCallbackUrl(baseUrl) };
}

/** Key of the SID → message lookup item the status webhook resolves. */
export function deliveryLookupKey(sid) {
  return { PK: `SID#${sid}`, SK: DELIVERY_LOOKUP_SK };
}

/**
 * SID#<sid> lookup item (7-day TTL — well past Twilio's callback window) so the
 * status webhook finds the message without a scan. convPK/convSK point at the
 * outbound CONV row when the sender wrote one; null otherwise (the status is
 * then recorded on this item). Returns null for a simulated send (no carrier,
 * no callback) or when no SID came back.
 */
export function deliveryLookupItem({ sid, simulated = false, teamId, phone = null, convPK = null, convSK = null, nowMs = Date.now() } = {}) {
  if (!sid || simulated) return null;
  return {
    ...deliveryLookupKey(sid),
    team_id:    teamId ?? null,
    phone:      phone ?? null,
    conv_pk:    convPK ?? null,
    conv_sk:    convSK ?? null,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + DELIVERY_LOOKUP_TTL_S,
  };
}
