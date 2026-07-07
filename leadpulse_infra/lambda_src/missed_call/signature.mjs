/**
 * Pure Twilio webhook-signature validation (KAN-60) — node:crypto only,
 * unit-testable in the no-npm-install CI harness.
 *
 * Byte-equivalent to twilio.validateRequest (verified against twilio@6.0.2 —
 * the golden vector in tests/missed_call.test.mjs was cross-checked against the
 * library): X-Twilio-Signature is
 *
 *     base64( HMAC-SHA1( authToken, url + concat(sortedParamNames + values) ) )
 *
 * where `url` is the full webhook URL as configured on the number (scheme,
 * host, path, query string) and the POST params are sorted alphabetically by
 * name. Implemented as a pure sibling module (instead of calling
 * twilio.validateRequest inside the handler) so the KAN-60 AC
 * "invalid signature → reject" is covered by tests/*.test.mjs, which may only
 * import dependency-free modules. Fail-closed: malformed or missing inputs
 * return false — they never throw.
 */
import crypto from "node:crypto";

/** The signature Twilio computes for a given auth token, URL and POST params. */
export function computeTwilioSignature(authToken, url, params = {}) {
  let data = String(url ?? "");
  for (const key of Object.keys(params).sort()) {
    data += key + String(params[key] ?? "");
  }
  return crypto
    .createHmac("sha1", String(authToken))
    .update(Buffer.from(data, "utf8"))
    .digest("base64");
}

/** Constant-time check of the X-Twilio-Signature header. Fail-closed. */
export function isValidTwilioSignature(authToken, signature, url, params = {}) {
  if (!authToken || typeof signature !== "string" || signature.length === 0) return false;
  const expected = Buffer.from(computeTwilioSignature(authToken, url, params));
  const given = Buffer.from(signature);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}
