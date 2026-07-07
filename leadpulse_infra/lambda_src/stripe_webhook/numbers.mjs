/**
 * Pure Twilio number-purchase config (KAN-60) — node builtins only, unit-testable
 * (tests/missed_call.test.mjs).
 *
 * Newly provisioned tenant numbers must point their VOICE webhook at the
 * missed-call handler (voiceUrl → POST /v1/webhook/twilio/voice) alongside the
 * existing inbound-SMS webhook. voiceUrl is optional so an environment that has
 * not wired the voice route yet purchases numbers with today's SMS-only config
 * byte-identically.
 */
export function numberPurchaseParams(phoneNumber, smsUrl, voiceUrl = null) {
  const params = { phoneNumber, smsMethod: "POST", smsUrl };
  if (voiceUrl) {
    params.voiceMethod = "POST";
    params.voiceUrl = voiceUrl;
  }
  return params;
}
