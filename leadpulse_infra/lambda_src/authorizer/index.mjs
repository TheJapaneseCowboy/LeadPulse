/**
 * LAMBDA AUTHORIZER — validates JWTs from EITHER Cognito pool.
 * Security Spec §4: two pools (brokers + agents), role-based route enforcement.
 * Returns simple V2 response with context (team_id, role, sub) for downstream.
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
  _exp    = Date.now() + 3_600_000; // Cache JWKS for 1 hour.
  return _config;
}

function getJWKS(issuer) {
  if (!jwksCache[issuer])
    jwksCache[issuer] = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  return jwksCache[issuer];
}

// Role-based route restrictions (Security Spec §4).
const BROKER_ONLY = ["/v1/agents", "/v1/billing", "/v1/config", "/v1/lpp/scores", "/v1/team"];
const AGENT_ONLY  = ["/v1/leads/claim", "/v1/dashboard/me", "/v1/leads/mine"];

function isAuthorized(role, routeKey) {
  const path = routeKey.split(" ")[1] ?? "";
  if (BROKER_ONLY.some(p => path.startsWith(p)) && role !== "broker") return false;
  if (AGENT_ONLY.some(p => path.startsWith(p))  && role !== "agent")  return false;
  return true;
}

export const handler = async (event) => {
  const token = (event.headers?.authorization ?? event.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return { isAuthorized: false };

  try {
    const config = await getConfig();

    // Try broker pool first, then agent pool.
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
          context: { team_id: teamId, role, sub: payload.sub },
        };
      } catch { /* try next pool */ }
    }
  } catch (err) {
    console.log(JSON.stringify({ level: "WARN", event: "AUTH_FAIL", error: err.message, ts: Date.now() }));
  }

  return { isAuthorized: false };
};
