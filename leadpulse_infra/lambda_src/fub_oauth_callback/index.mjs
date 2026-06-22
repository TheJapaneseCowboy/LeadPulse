/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB OAUTH CALLBACK  —  lambda_src/fub_oauth_callback/index.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 *  Public route:  GET /v1/crm/fub/oauth/redirect?code=...&state=...&response=approved
 *  (No authorizer — Follow Up Boss redirects the browser here unauthenticated.)
 *
 *  Flow:
 *    1) Validate + read the one-time STATE# item (gives us team_id).
 *    2) Read the FUB OAuth client_id + client_secret from Secrets Manager.
 *    3) Exchange the auth code for tokens at FUB's token endpoint (HTTP Basic).
 *    4) Store access + refresh tokens per-tenant on TEAM#{teamId}/METADATA
 *       (encrypted at rest by the table CMK), set fub_auth_method="oauth",
 *       and REMOVE any prior fub_api_key.
 *    5) Delete the STATE# item (one-time use) and 302 back to the dashboard.
 *
 *  Replaces the prior placeholder, which was a copy of fub_oauth_init and
 *  returned 403 "no tenant context" on this public route (defect D-7).
 * ─────────────────────────────────────────────────────────────────────────────
 */
import {
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
} from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  validateCallbackParams, isStateExpired, basicAuthHeader,
  buildTokenExchangeForm, credsFromTokenResponse,
} from "./oauth.mjs";

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME     = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const REDIRECT_URI   = process.env.FUB_OAUTH_REDIRECT_URI || "https://api.appointmentturn.com/v1/crm/fub/oauth/redirect";
const DASHBOARD_URL  = process.env.DASHBOARD_URL || "https://app.appointmentturn.com/dashboard";
const TOKEN_ENDPOINT = "https://app.followupboss.com/oauth/token";

// 302 back to the dashboard with a success or error flag the SPA can show.
function redirect(qs) {
  return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}?${qs}` } };
}

export const handler = async (event) => {
  const q = event?.queryStringParameters || {};
  const { code, state, response } = q;

  try {
    const paramErr = validateCallbackParams({ code, state, response });
    if (paramErr) {
      if (paramErr === "missing_params") console.warn(JSON.stringify({ level: "WARN", event: "FUB_CB_MISSING_PARAMS" }));
      return redirect(`fub_error=${paramErr}`);
    }

    // 1) Validate + read the one-time state.
    const stateRes = await ddb.send(new GetItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `STATE#${state}` }, SK: { S: "FUB_OAUTH" } },
    }));
    if (!stateRes.Item) {
      console.warn(JSON.stringify({ level: "WARN", event: "FUB_CB_UNKNOWN_STATE" }));
      return redirect("fub_error=invalid_state");
    }
    const teamId = stateRes.Item.team_id?.S;
    const exp    = Number(stateRes.Item.expires_at?.N || 0);
    if (!teamId) return redirect("fub_error=invalid_state");
    if (isStateExpired(exp, Math.floor(Date.now() / 1000))) {
      return redirect("fub_error=state_expired");
    }

    // 2) Read the OAuth client credentials.
    const sec = JSON.parse(
      (await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }))).SecretString || "{}"
    );
    const clientId     = sec.oauth_client_id;
    const clientSecret = sec.oauth_client_secret;
    if (!clientId || !clientSecret) {
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_CB_CLIENT_CREDS_MISSING" }));
      return redirect("fub_error=server_config");
    }

    // 3) Exchange the auth code for tokens. FUB requires HTTP Basic auth
    //    (base64 of client_id:client_secret); params are form-encoded.
    // FUB carries the client credentials in the Basic auth header; the body is
    // form-encoded grant_type / code / redirect_uri / state (per FUB OAuth docs).
    const tokenResp = await fetch(TOKEN_ENDPOINT, {
      method:  "POST",
      headers: {
        Authorization:  basicAuthHeader(clientId, clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept:         "application/json",
      },
      body: buildTokenExchangeForm({ code, redirectUri: REDIRECT_URI, state }),
    });
    if (!tokenResp.ok) {
      const errText = await tokenResp.text().catch(() => "");
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_CB_TOKEN_EXCHANGE_FAIL", status: tokenResp.status, body: errText.slice(0, 200) }));
      return redirect("fub_error=token_exchange");
    }
    const tok = await tokenResp.json();
    if (!tok.access_token) {
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_CB_NO_ACCESS_TOKEN" }));
      return redirect("fub_error=token_exchange");
    }
    const nowS  = Math.floor(Date.now() / 1000);
    const creds = credsFromTokenResponse(tok, nowS);

    // 4) Store tokens per-tenant on TEAM METADATA (encrypted at rest by the table CMK).
    //    Marshal the plain creds object to a DynamoDB Map.
    const credsMap = {
      access_token: { S: creds.access_token },
      token_type:   { S: creds.token_type },
      scope:        { S: creds.scope },
      obtained_at:  { N: String(creds.obtained_at) },
    };
    if (creds.refresh_token) credsMap.refresh_token = { S: creds.refresh_token };
    if (creds.expires_at)    credsMap.expires_at    = { N: String(creds.expires_at) };

    await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
      UpdateExpression: "SET fub_oauth_credentials = :c, fub_auth_method = :m, fub_connected_at = :n, updated_at = :n REMOVE fub_api_key",
      ExpressionAttributeValues: {
        ":c": { M: credsMap },
        ":m": { S: "oauth" },
        ":n": { N: String(nowS) },
      },
    }));

    // 5) Consume the one-time state, then redirect.
    await ddb.send(new DeleteItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `STATE#${state}` }, SK: { S: "FUB_OAUTH" } },
    })).catch(() => {});

    console.log(JSON.stringify({ level: "INFO", event: "FUB_OAUTH_CONNECTED", teamId, ts: nowS }));
    return redirect("fub_connected=1");
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "FUB_CB_ERROR", message: err?.message }));
    return redirect("fub_error=server_error");
  }
};
