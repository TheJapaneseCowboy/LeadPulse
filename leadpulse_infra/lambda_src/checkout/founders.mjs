/**
 * Pure founders-program helpers (KAN-70) — node builtins only, unit-testable.
 *
 * First 100 public REGISTRATIONS (plus one reserved founder via manual grant) get a lifetime (Stripe duration:"forever") discount.
 * No shareable codes exist: eligibility is decided server-side and the Checkout
 * Session locks customer_email to the token's email, so forwarding a link is
 * useless. Slots are CONSUMED only on checkout.session.completed; a click only
 * RESERVES for the lifetime of the Stripe session (60 min + grace).
 *
 * DynamoDB records (main table):
 *   SYS#FOUNDERS / COUNTER          slots_taken (reserved+consumed, gate ≤ 50),
 *                                   consumed (monotonic → founder_number)
 *   SYS#FOUNDERS / RES#<email>      in-flight reservation (session_id, expires_at)
 *   SYS#FOUNDER_GRANT#<email>/GRANT manual pre-authorization (bypasses counter)
 *   SYS#FOUNDER#<email> / FOUNDER   permanent record of a consumed founder —
 *                                   powers re-apply on resubscribe (lifetime
 *                                   survives cancellation, ticket decision #4)
 *
 * NOTE: stripe_webhook carries its own copy of this module (lambdas are zipped
 * per-directory; same duplication precedent as consent.mjs). tests/founders.test.mjs
 * imports BOTH copies and asserts identical behavior to prevent drift.
 */
import crypto from "node:crypto";

export const MAX_FOUNDERS = 100;
export const COUNTER_KEY = { PK: "SYS#FOUNDERS", SK: "COUNTER" };
export const RESERVATION_TTL_S = 3_900; // Stripe session 3600s + 5 min grace

const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

/** HS256 founder token — same scheme as the onboarding resume token. */
export function signFounderToken(payload, secret) {
  const header = b64u({ alg: "HS256", typ: "JWT" });
  const body   = b64u(payload);
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

/** Verify + expiry check. Returns { email } or null. Never throws. */
export function verifyFounderToken(token, secret, nowS = Math.floor(Date.now() / 1000)) {
  try {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3 || !secret) return null;
    const expected = crypto.createHmac("sha256", secret)
      .update(`${parts[0]}.${parts[1]}`).digest("base64url");
    const a = Buffer.from(parts[2]), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (typeof payload.exp !== "number" || nowS >= payload.exp) return null;
    const email = normalizeEmail(payload.e ?? payload.email);
    return email ? { email } : null;
  } catch { return null; }
}

export function normalizeEmail(email) {
  const e = String(email ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Permanent consumed-founder record key (re-apply on resubscribe). */
export function founderRecordKey(email) {
  return { PK: `SYS#FOUNDER#${email}`, SK: "FOUNDER" };
}

/** Manual grant key — pre-authorization that bypasses the 50-slot counter. */
export function grantRecordKey(email) {
  return { PK: `SYS#FOUNDER_GRANT#${email}`, SK: "GRANT" };
}

export function reservationKey(email) {
  return { PK: "SYS#FOUNDERS", SK: `RES#${email}` };
}

/** In-flight reservation item; session_id is attached after session creation. */
export function reservationItem(email, nowS = Math.floor(Date.now() / 1000)) {
  return {
    ...reservationKey(email),
    email,
    created_at: nowS,
    expires_at: nowS + RESERVATION_TTL_S, // data-hygiene backstop; primary release is checkout.session.expired
  };
}

/** Permanent founder record written at consumption. */
export function founderRecord(email, founderNumber, grantType, nowIso = new Date().toISOString()) {
  return {
    ...founderRecordKey(email),
    email,
    founder_number: founderNumber,
    founder_grant: grantType, // "waitlist_first50" | "manual"
    granted_at: nowIso,
  };
}
