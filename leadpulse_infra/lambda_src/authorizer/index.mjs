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
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const sm = new SecretsManagerClient({});
let _config = null, _exp = 0;
const jwksCache = {};

async function getConfig() {
  if (Date.now() < _exp) return _config;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }));
  _config = JSON.parse(r.SecretString);
  _exp    = Date.now() + 3_600_000;
  return _config;
}

function getJWKS(issuer) {
  if (!jwksCache[issuer])
    jwksCache[issuer] = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  return jwksCache[issuer];
}

function extractToken(event) {
  const auth = event.headers?.authorization ?? event.headers?.Authorization;
  if (auth) return auth.replace(/^Bearer\s+/i, "");
  const cookieHeader = event.headers?.cookie ?? event.headers?.Cookie ?? "";
  const m = cookieHeader.match(/(?:^|;\s*)at_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

const BROKER_ONLY = ["/v1/agents", "/v1/billing", "/v1/config", "/v1/lpp/scores", "/v1/team", "/v1/crm"];
const AGENT_ONLY  = ["/v1/leads/claim", "/v1/dashboard/me", "/v1/leads/mine"];

function isAuthorized(role, routeKey) {
  const path = routeKey.split(" ")[1] ?? "";
  if (BROKER_ONLY.some(p => path.startsWith(p)) && role !== "broker") return false;
  if (AGENT_ONLY.some(p => path.startsWith(p))  && role !== "agent")  return false;
  return true;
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
        const jwks = getJWKS(issuer);
        const { payload } = await jwtVerify(token, jwks, { issuer, audience });
        const teamId = payload.tenant_id ?? payload["custom:team_id"];
        const role   = payload.role      ?? payload["custom:role"] ?? "agent";

        if (!teamId) return { isAuthorized: false };
        if (!isAuthorized(role, event.routeKey ?? "")) return { isAuthorized: false };

        return {
          isAuthorized: true,
          context: {
            team_id: teamId,
            role,
            sub:   payload.sub,
            email: payload.email ?? "",     // PHASE 3.1 — for dashboard profile display
          },
        };
      } catch { /* try next pool */ }
    }
  } catch (err) {
    console.log(JSON.stringify({ level: "WARN", event: "AUTH_FAIL", error: err.message, ts: Date.now() }));
  }

  return { isAuthorized: false };
};
