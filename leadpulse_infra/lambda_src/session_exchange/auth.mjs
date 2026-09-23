/**
 * Pure authorizer core (KAN-66) — node builtins only, unit-testable.
 *
 * Replaces the `jose` dependency with a node:crypto RS256 verifier so the
 * auth boundary is covered by tests/authorizer.test.mjs (same precedent as
 * the hand-rolled HS256 in lambda_src/routing/jwt.mjs). index.mjs fetches
 * the Cognito JWKS (built-in fetch, nodejs20.x) and calls verifyJwt with it.
 *
 * Verification rules (fail-closed — any miss returns null):
 *   - exactly 3 token segments, JSON header/payload
 *   - alg pinned to RS256 (rejects "none" / HS256 downgrade attempts)
 *   - RSA signature over `<header>.<payload>` must verify against a JWKS key
 *     (kid-matched when the token carries a kid)
 *   - iss must equal the expected issuer, aud must contain the client id
 *   - exp REQUIRED and in the future; nbf honored when present
 */
import crypto from "node:crypto";

function b64urlJson(seg) {
  try { return JSON.parse(Buffer.from(seg, "base64url").toString("utf8")); }
  catch { return null; }
}

/** Structural decode only — no verification. Exposed for kid-based JWKS refresh. */
export function decodeJwt(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  const header  = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  if (!header || typeof header !== "object" ||
      !payload || typeof payload !== "object") return null;
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: parts[2] };
}

/**
 * Verify an RS256 JWT against a JWKS ({ keys: [...] }).
 * Returns the payload on success, null on ANY failure.
 */
export function verifyJwt(token, jwks, { issuer, audience, nowS = Math.floor(Date.now() / 1000) } = {}) {
  const d = decodeJwt(token);
  if (!d) return null;
  if (d.header.alg !== "RS256") return null;                    // alg pinning

  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const candidates = d.header.kid ? keys.filter(k => k.kid === d.header.kid) : keys;
  const sig = Buffer.from(d.signature, "base64url");

  let sigOk = false;
  for (const jwk of candidates) {
    if (jwk.kty !== "RSA") continue;
    try {
      const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
      if (crypto.verify("RSA-SHA256", Buffer.from(d.signingInput), key, sig)) {
        sigOk = true;
        break;
      }
    } catch { /* malformed key — try the next one */ }
  }
  if (!sigOk) return null;

  const p = d.payload;
  if (issuer && p.iss !== issuer) return null;
  if (audience) {
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    if (!aud.includes(audience)) return null;
  }
  if (typeof p.exp !== "number" || nowS >= p.exp) return null;  // exp required
  if (typeof p.nbf === "number" && nowS < p.nbf) return null;
  return p;
}

/** Token from the Authorization header OR the `at_session` httpOnly cookie. */
export function extractToken(event) {
  const auth = event?.headers?.authorization ?? event?.headers?.Authorization;
  if (auth) return auth.replace(/^Bearer\s+/i, "");
  const cookieHeader = event?.headers?.cookie ?? event?.headers?.Cookie ?? "";
  const m = cookieHeader.match(/(?:^|;\s*)at_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

// Security Spec §4: role-based route enforcement.
// KAN-19: /v1/leads/claim moved OUT of AGENT_ONLY — solo tenants' brokers
// claim leads too. The dashboard handler enforces the finer rule (roster
// agents claim their own tokens; brokers claim only SOLO_BROKER tokens).
export const BROKER_ONLY = ["/v1/agents", "/v1/billing", "/v1/config", "/v1/lpp/scores", "/v1/team", "/v1/crm"];
export const AGENT_ONLY  = ["/v1/dashboard/me", "/v1/leads/mine"];

export function isAuthorized(role, routeKey) {
  const path = routeKey.split(" ")[1] ?? "";
  if (BROKER_ONLY.some(p => path.startsWith(p)) && role !== "broker") return false;
  if (AGENT_ONLY.some(p => path.startsWith(p))  && role !== "agent")  return false;
  return true;
}

/**
 * Tenant/role claim extraction + route enforcement on a VERIFIED payload.
 * Returns the API Gateway simple-response authorizer result.
 */
export function authResponse(payload, routeKey) {
  const teamId = payload.tenant_id ?? payload["custom:team_id"];
  const role   = payload.role      ?? payload["custom:role"] ?? "agent";

  if (!teamId) return { isAuthorized: false };
  if (!isAuthorized(role, routeKey ?? "")) return { isAuthorized: false };

  return {
    isAuthorized: true,
    context: {
      team_id: teamId,
      role,
      sub:   payload.sub,
      email: payload.email ?? "",   // PHASE 3.1 — for dashboard profile display
    },
  };
}
