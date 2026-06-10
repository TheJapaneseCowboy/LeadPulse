/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  SHARED FUB CLIENT  —  lambda_src/_shared/fub-client.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 *  Single source of truth for authenticating to the Follow Up Boss API.
 *
 *  Handles BOTH connection methods transparently:
 *    1. OAuth (primary)  — per-tenant access/refresh tokens stored on the
 *                          TEAM#<id> METADATA record under `fub_oauth_credentials`.
 *                          Auto-refreshes the 1-hour access token when expired.
 *    2. API key (fallback) — per-tenant `fub_api_key` (Basic auth).
 *
 *  EVERY request carries the registered System headers (X-System / X-System-Key),
 *  which FUB requires on all calls for source attribution. These live in the
 *  shared secret leadpulse/crm/followupboss (system_name / system_key).
 *
 *  USAGE (from crm_sync or any Lambda):
 *    import { fubFetch } from "../_shared/fub-client.mjs";
 *    const res = await fubFetch(teamId, "/v1/people", { method: "POST", body: JSON.stringify(payload) });
 *
 *  fubFetch resolves the tenant's auth method, refreshes tokens if needed,
 *  injects all required headers, and returns the raw fetch Response.
 *
 *  DEPLOYMENT NOTE: The Terraform build zips each function's own directory
 *  (source_dir = lambda_src/<key>). A file in lambda_src/_shared is NOT
 *  automatically included in another function's zip. Two options:
 *    (A) Copy this file into each consuming function's dir at build time, OR
 *    (B) Package it as a Lambda layer.
 *  See ENGINEERING_SPEC PDF §"Shared code packaging" for the chosen approach.
 *  The simplest zero-infra option (A) is a one-line cp in the build step —
 *  documented in the deployment guide.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME    = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";

const FUB_API_BASE   = "https://api.followupboss.com";
const FUB_TOKEN_URL  = "https://app.followupboss.com/oauth/token";   // verified against FUB docs
const REFRESH_SKEW_S = 120;  // refresh if token expires within 2 minutes

// ── Secret cache (5-min TTL) ─────────────────────────────────────────────────
let _fubSecret = null, _fubSecretExp = 0;
async function getFubSecret() {
  if (_fubSecret && Date.now() < _fubSecretExp) return _fubSecret;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }));
  _fubSecret = JSON.parse(r.SecretString || "{}");
  _fubSecretExp = Date.now() + 300_000;
  return _fubSecret;
}

// ── Read tenant METADATA (auth material) ─────────────────────────────────────
async function getTeamAuth(teamId) {
  const { Item } = await ddb.send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
  }));
  if (!Item) throw new Error(`FUB: team ${teamId} not found`);
  return Item;
}

// ── Refresh an expired OAuth access token ────────────────────────────────────
// POST https://app.followupboss.com/oauth/token
// Authorization: Basic base64(client_id:client_secret)
// body: grant_type=refresh_token&refresh_token=...
async function refreshAccessToken(teamId, refreshToken) {
  const { oauth_client_id, oauth_client_secret } = await getFubSecret();
  if (!oauth_client_id || !oauth_client_secret) {
    throw new Error("FUB: oauth_client_id/secret not configured in secret");
  }

  const basic = Buffer.from(`${oauth_client_id}:${oauth_client_secret}`).toString("base64");
  const resp = await fetch(FUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`FUB token refresh failed (${resp.status}): ${txt}`);
  }

  const tok = await resp.json();   // { access_token, token_type, expires_in, refresh_token }
  const newExpiresAt = Math.floor(Date.now() / 1000) + (tok.expires_in || 3600);

  // Persist rotated tokens. FUB may return a new refresh_token — store whichever we have.
  await ddb.send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
    UpdateExpression: "SET fub_oauth_credentials.access_token = :a, fub_oauth_credentials.expires_at = :e, fub_oauth_credentials.refresh_token = :r, updated_at = :t",
    ExpressionAttributeValues: {
      ":a": { S: tok.access_token },
      ":e": { N: String(newExpiresAt) },
      ":r": { S: tok.refresh_token || refreshToken },
      ":t": { N: String(Date.now()) },
    },
  }));

  return tok.access_token;
}

// ── Resolve a usable Authorization header for the tenant ─────────────────────
async function resolveAuthHeader(teamId, item) {
  const oauth = item.fub_oauth_credentials?.M;
  if (oauth) {
    const expiresAt = parseInt(oauth.expires_at?.N || "0", 10);
    const nowS = Math.floor(Date.now() / 1000);
    let accessToken = oauth.access_token?.S;
    const refreshToken = oauth.refresh_token?.S;

    if (nowS + REFRESH_SKEW_S >= expiresAt) {
      if (!refreshToken) throw new Error(`FUB: token expired and no refresh_token for team ${teamId}`);
      accessToken = await refreshAccessToken(teamId, refreshToken);
    }
    return { scheme: "oauth", header: `Bearer ${accessToken}` };
  }

  // Fallback: API key (Basic auth, key as username, blank password)
  const apiKey = item.fub_api_key?.S;
  if (apiKey) {
    const basic = Buffer.from(`${apiKey}:`).toString("base64");
    return { scheme: "api_key", header: `Basic ${basic}` };
  }

  throw new Error(`FUB: no OAuth credentials or API key connected for team ${teamId}`);
}

/**
 * fubFetch — authenticated request to the FUB API for a given tenant.
 * @param {string} teamId   e.g. "TEAM-abc123"
 * @param {string} path     e.g. "/v1/people"
 * @param {object} options  standard fetch options (method, body, extra headers)
 * @returns {Promise<Response>}
 */
export async function fubFetch(teamId, path, options = {}) {
  const [{ system_name, system_key }, item] = await Promise.all([
    getFubSecret(),
    getTeamAuth(teamId),
  ]);

  if (!system_name || !system_key) {
    throw new Error("FUB: system_name/system_key (X-System) not configured in secret");
  }

  const auth = await resolveAuthHeader(teamId, item);

  const url = path.startsWith("http") ? path : `${FUB_API_BASE}${path}`;
  const headers = {
    "Authorization": auth.header,
    "X-System": system_name,
    "X-System-Key": system_key,
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };

  return fetch(url, { ...options, headers });
}

/**
 * fubAuthMethod — returns "oauth" | "api_key" | "none" for a tenant.
 * Useful for dashboard status display.
 */
export async function fubAuthMethod(teamId) {
  const item = await getTeamAuth(teamId);
  if (item.fub_oauth_credentials?.M) return "oauth";
  if (item.fub_api_key?.S) return "api_key";
  return "none";
}
