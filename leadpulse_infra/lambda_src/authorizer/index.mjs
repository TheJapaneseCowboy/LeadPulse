/**
 * LAMBDA AUTHORIZER — validates JWTs from EITHER Cognito pool.
 * Security Spec §4: two pools (brokers + agents), role-based route enforcement.
 *
 * ── PHASE 3 ──────────────────────────────────────────────────────────────────
 * Token read from the `at_session` httpOnly cookie OR the Authorization header.
 *
 * ── PHASE 3.1 ────────────────────────────────────────────────────────────────
 * - Adds `email` to the returned context (for the dashboard profile display).
 * - Adds "/v1/crm" to BROKER_ONLY so the FUB OAuth "start" endpoint is broker-only
 *   (the public /v1/crm/fub/oauth/redirect callback has no authorizer, so it is
 *   unaffected).
 *
 * ── KAN-66 ───────────────────────────────────────────────────────────────────
 * JWT verification moved from `jose` to the pure node:crypto RS256 verifier in
 * ./auth.mjs (unit-tested in tests/authorizer.test.mjs; same precedent as the
 * hand-rolled HS256 in routing/jwt.mjs). This file now only does I/O:
 *   - SECRET_COGNITO config (1-h cache)
 *   - JWKS fetch per issuer via built-in fetch (1-h cache, forced refresh once
 *     when a token carries an unknown kid — covers key rotation)
 * The `jose` dependency is removed from package.json.
 */
import { verifyJwt, decodeJwt, extractToken, authResponse } from "./auth.mjs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const sm = new SecretsManagerClient({});
let _config = null, _exp = 0;
const jwksCache = {};   // issuer → { jwks, exp }

async function getConfig() {
  if (Date.now() < _exp) return _config;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }));
  _config = JSON.parse(r.SecretString);
  _exp    = Date.now() + 3_600_000;
  return _config;
}

async function getJwks(issuer, force = false) {
  const cached = jwksCache[issuer];
  if (!force && cached && Date.now() < cached.exp) return cached.jwks;
  const r = await fetch(`${issuer}/.well-known/jwks.json`);
  if (!r.ok) throw new Error(`JWKS fetch failed: ${r.status}`);
  const jwks = await r.json();
  jwksCache[issuer] = { jwks, exp: Date.now() + 3_600_000 };
  return jwks;
}

export const handler = async (event) => {
  const token = extractToken(event);
  if (!token) return { isAuthorized: false };

  try {
    const config = await getConfig();

    for (const [issuer, audience] of [
      [config.broker_issuer, config.broker_client_id],
      [config.agent_issuer,  config.agent_client_id],
    ]) {
      try {
        let jwks    = await getJwks(issuer);
        let payload = verifyJwt(token, jwks, { issuer, audience });

        // Key rotation: token kid unknown to the cached JWKS → refetch once.
        if (!payload) {
          const kid = decodeJwt(token)?.header?.kid;
          if (kid && !(jwks.keys ?? []).some(k => k.kid === kid)) {
            jwks    = await getJwks(issuer, true);
            payload = verifyJwt(token, jwks, { issuer, audience });
          }
        }
        if (!payload) continue;   // try next pool

        return authResponse(payload, event.routeKey ?? "");
      } catch { /* try next pool */ }
    }
  } catch (err) {
    console.log(JSON.stringify({ level: "WARN", event: "AUTH_FAIL", error: err.message, ts: Date.now() }));
  }

  return { isAuthorized: false };
};
