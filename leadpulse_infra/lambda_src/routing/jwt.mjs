/**
 * Pure HS256 claim-token sign/verify — node:crypto only (no external deps), so
 * it is unit-testable in CI and bundled into the routing zip. This is the exact
 * scheme the escalation and dashboard Lambdas verify against; the test here
 * guards the shared algorithm (round-trip, tamper detection, expiry).
 */
import crypto from "node:crypto";

export function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

// Returns the decoded payload on success, or null on bad shape / bad signature /
// expiry. Constant-time signature compare. `nowSec` is injectable for tests.
export function verifyToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest("base64url");
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], "base64url").toString()); } catch { return null; }
  if (typeof payload.exp === "number" && payload.exp < nowSec) return null;
  return payload;
}
