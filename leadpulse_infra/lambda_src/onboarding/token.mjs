/**
 * token.mjs — PURE HS256 onboarding token (sign + verify), node builtins only.
 *
 * The same scheme the routing/escalation claim tokens use. stripe_webhook SIGNS
 * a resume token into the welcome email; onboarding /start VERIFIES it. Unit-
 * tested in tests/onboard_token.test.mjs (round-trip, tamper, expiry, malformed).
 */
import crypto from "crypto";

export function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

export function verifyToken(token, secret) {
  const p = String(token || "").split(".");
  if (p.length !== 3) return null;
  const sig = crypto.createHmac("sha256", secret).update(`${p[0]}.${p[1]}`).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(p[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(p[1], "base64url").toString()); }
  catch { return null; }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}
