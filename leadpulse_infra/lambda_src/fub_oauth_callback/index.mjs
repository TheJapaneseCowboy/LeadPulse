/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB OAUTH CALLBACK  —  lambda_src/fub_oauth_callback/index.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 *  Public API Gateway route (GET /v1/crm/fub/oauth/redirect). FUB redirects the
 *  browser here after the user approves/denies consent. Security comes from the
 *  opaque, single-use `state` token (looked up server-side), NOT from auth on
 *  this route — the user is mid-OAuth and has no JWT yet.
 *
 *  FUB callback query params (verified):
 *    response = approved | denied
 *    code     = <auth_code>            (omitted when denied)
 *    state    = <opaque value we sent>
 *
 *  Token exchange (verified):
 *    POST https://app.followupboss.com/oauth/token
 *    Authorization: Basic base64(client_id:client_secret)
 *    Content-Type: application/x-www-form-urlencoded
 *    body: grant_type=authorization_code, code, redirect_uri, state
 *  Success: { access_token, token_type:"Bearer", expires_in:3600, refresh_token }
 *
 *  UX: always 302-redirect back to the dashboard with a status flag, so the user
 *  never sees a raw JSON error.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import {
  DynamoDBClient, GetItemCommand, UpdateItemCommand, DeleteItemCommand,
} from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME     = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const REDIRECT_URI   = process.env.FUB_OAUTH_REDIRECT_URI || "https://api.appointmentturn.com/v1/crm/fub/oauth/redirect";
const DASHBOARD_URL  = process.env.DASHBOARD_URL || "https://app.appointmentturn.com/dashboard";
const FUB_TOKEN_URL  = "https://app.followupboss.com/oauth/token";

function redirect(query) {
  return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}?${query}` } };
}

export const handler = async (event) => {
  const q = event.queryStringParameters || {};
  const { response, code, state, error, error_description } = q;

  console.log(`[FUB OAuth Callback] response=${response} state=${state?.slice(0, 8)}… hasCode=${!!code}`);

  try {
    // 0. FUB-level error (rare; standardized OAuth error payload)
    if (error) {
      console.error(`[FUB OAuth Callback] FUB error: ${error} — ${error_description}`);
      return redirect(`fub_error=${encodeURIComponent(error)}`);
    }

    // 1. Consent denied
    if (response === "denied") {
      console.log("[FUB OAuth Callback] User denied consent");
      return redirect("fub_error=denied");
    }

    if (!code || !state) {
      return redirect("fub_error=missing_params");
    }

    // 2. Resolve opaque state → team_id (single-use, TTL-bounded item)
    const { Item: stateItem } = await ddb.send(new GetItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `STATE#${state}` }, SK: { S: "FUB_OAUTH" } },
    }));

    if (!stateItem) {
      console.error("[FUB OAuth Callback] Unknown or expired state");
      return redirect("fub_error=invalid_state");
    }

    const teamId    = stateItem.team_id?.S;
    const userEmail = stateItem.user_email?.S || "unknown";
    const ttl       = parseInt(stateItem.expires_at?.N || "0", 10);

    // Defensive expiry check (DynamoDB TTL deletion can lag up to 48h)
    if (Math.floor(Date.now() / 1000) > ttl) {
      await ddb.send(new DeleteItemCommand({
        TableName: TABLE_NAME, Key: { PK: { S: `STATE#${state}` }, SK: { S: "FUB_OAUTH" } },
      }));
      return redirect("fub_error=expired_state");
    }

    // 3. Exchange auth_code → tokens (Basic auth)
    const { oauth_client_id, oauth_client_secret } = JSON.parse(
      (await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }))).SecretString || "{}"
    );
    if (!oauth_client_id || !oauth_client_secret) throw new Error("FUB OAuth credentials not configured");

    const basic = Buffer.from(`${oauth_client_id}:${oauth_client_secret}`).toString("base64");
    const tokenResp = await fetch(FUB_TOKEN_URL, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type:   "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        state,
      }).toString(),
    });

    if (!tokenResp.ok) {
      const txt = await tokenResp.text();
      console.error(`[FUB OAuth Callback] Token exchange failed (${tokenResp.status}): ${txt}`);
      return redirect("fub_error=token_exchange");
    }

    const tok = await tokenResp.json();   // { access_token, token_type, expires_in, refresh_token }
    const expiresAt = Math.floor(Date.now() / 1000) + (tok.expires_in || 3600);

    // 4. Persist tokens on the tenant METADATA record
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
      UpdateExpression: "SET fub_oauth_credentials = :c, fub_auth_method = :m, fub_connected_at = :n, updated_at = :t REMOVE fub_api_key",
      ExpressionAttributeValues: {
        ":c": { M: {
          access_token:  { S: tok.access_token },
          refresh_token: { S: tok.refresh_token },
          token_type:    { S: tok.token_type || "Bearer" },
          expires_at:    { N: String(expiresAt) },
          connected_at:  { N: String(Math.floor(Date.now() / 1000)) },
          user_email:    { S: userEmail },
        }},
        ":m": { S: "oauth" },
        ":n": { N: String(Math.floor(Date.now() / 1000)) },
        ":t": { N: String(Date.now()) },
      },
    }));

    // 5. Consume the state (single-use)
    await ddb.send(new DeleteItemCommand({
      TableName: TABLE_NAME, Key: { PK: { S: `STATE#${state}` }, SK: { S: "FUB_OAUTH" } },
    }));

    console.log(`[FUB OAuth Callback] Connected team ${teamId} (expires ${expiresAt})`);
    return redirect("fub_connected=true");

  } catch (err) {
    console.error("[FUB OAuth Callback] Unhandled error:", err.message);
    return redirect("fub_error=server_error");
  }
};
