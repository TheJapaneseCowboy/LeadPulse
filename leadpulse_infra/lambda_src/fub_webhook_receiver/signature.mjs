/**
 * Pure helpers for the FUB webhook receiver — node builtins only (crypto, Buffer),
 * so they unit-test in CI without an npm install and bundle alongside index.mjs.
 *
 * FUB signs every webhook with a `FUB-Signature` header: base64( HMAC-SHA256(
 * key = X-System-Key, message = raw JSON body ) ). We recompute and compare in
 * constant time. The X-System-Key is the system-wide key (same for all tenants),
 * stored in the FUB secret.
 */
import crypto from "node:crypto";

/** base64( HMAC-SHA256(systemKey, rawBody) ). */
export function computeFubSignature(rawBody, systemKey) {
  return crypto.createHmac("sha256", String(systemKey)).update(rawBody ?? "", "utf8").digest("base64");
}

/** Constant-time verify of the FUB-Signature header. Returns boolean. */
export function verifyFubSignature(rawBody, headerValue, systemKey) {
  if (!systemKey || !headerValue || rawBody == null) return false;
  const expected = Buffer.from(computeFubSignature(rawBody, systemKey));
  const got = Buffer.from(String(headerValue));
  if (expected.length !== got.length) return false;
  try {
    return crypto.timingSafeEqual(expected, got);
  } catch {
    return false;
  }
}

/** Parse + shape the FUB webhook notification. Returns null on malformed JSON. */
export function parseWebhookEvent(rawBody) {
  let p;
  try {
    p = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  const ids = Array.isArray(p.resourceIds) ? p.resourceIds.map(String) : [];
  return {
    eventId: p.eventId ?? null,
    event: p.event ?? null,
    resourceIds: ids,
    uri: p.uri ?? null,
  };
}
