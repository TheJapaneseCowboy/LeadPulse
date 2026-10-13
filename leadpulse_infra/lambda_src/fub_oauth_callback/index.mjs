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
import {
  apiBaseFromRedirect, buildWebhookUrl, buildWebhookRegistration,
} from "./webhook.mjs";
import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { emitAnalytics, ONBOARDING_VERSION } from "./analytics.mjs"; // GA4: fub_connected step (pure, tested, byte-identical copy)

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

// GA4 helpers on the low-level client: the dedup row is a plain Put with
// marshalled scalars; the secret is cached like the FUB one.
let _ga4 = null, _ga4Exp = 0;
async function ga4Secret() {
  if (Date.now() < _ga4Exp) return _ga4;
  try { _ga4 = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_GA4 || "leadpulse/ga4/main" }))).SecretString || "{}"); }
  catch { _ga4 = null; }
  _ga4Exp = Date.now() + 300_000;
  return _ga4;
}
const marshalScalar = (v) => typeof v === "number" ? { N: String(v) } : typeof v === "boolean" ? { BOOL: v } : { S: String(v) };
const ga4Ddb = { send: (cmd) => ddb.send(new PutItemCommand({ TableName: cmd.input.TableName, Item: Object.fromEntries(Object.entries(cmd.input.Item).map(([k, v]) => [k, marshalScalar(v)])), ConditionExpression: cmd.input.ConditionExpression })) };
class Ga4PutCommand { constructor(input) { this.input = input; } }

const TABLE_NAME     = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const REDIRECT_URI   = process.env.FUB_OAUTH_REDIRECT_URI || "https://api.appointmentturn.com/v1/crm/fub/oauth/redirect";
const DASHBOARD_URL  = process.env.DASHBOARD_URL || "https://app.appointmentturn.com/dashboard";
const TOKEN_ENDPOINT = "https://app.followupboss.com/oauth/token";
const FUB_WEBHOOKS_URL = "https://api.followupboss.com/v1/webhooks";

// Best-effort per-tenant webhook registration (KAN-13). FUB webhooks are
// per-account, so we register one for THIS tenant using its just-issued OAuth
// token, pointing at a per-tenant URL. Returns the new webhook id, or throws —
// the caller swallows errors so a registration failure never fails the connect.
// Events the receiver + worker consume (mirror fub_lead_worker/takeover.mjs
// WEBHOOK_EVENTS; each Lambda zip contains only its own dir).
const FUB_WEBHOOK_EVENTS = ["peopleCreated", "peopleUpdated", "textMessagesCreated"];

async function registerFubWebhook({ accessToken, sec, teamId, event = "peopleCreated" }) {
  const url = buildWebhookUrl(apiBaseFromRedirect(REDIRECT_URI), teamId);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (sec.x_system) headers["X-System"] = sec.x_system;
  if (sec.x_system_key) headers["X-System-Key"] = sec.x_system_key;
  const r = await fetch(FUB_WEBHOOKS_URL, {
    method: "POST",
    headers,
    body: buildWebhookRegistration({ event, url }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`FUB webhook register ${r.status}: ${t.slice(0, 150)}`);
  }
  const body = await r.json().catch(() => ({}));
  return body?.id ?? null;
}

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

    const updated = await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
      UpdateExpression: "SET fub_oauth_credentials = :c, fub_auth_method = :m, fub_connected_at = :n, updated_at = :n REMOVE fub_api_key",
      ExpressionAttributeValues: {
        ":c": { M: credsMap },
        ":m": { S: "oauth" },
        ":n": { N: String(nowS) },
      },
      ReturnValues: "ALL_NEW",
    }));

    // GA4 onboarding_step_completed(fub_connected): the authoritative state just
    // flipped. Consent-gated via the tenant's analytics record, deduplicated.
    {
      const a = updated?.Attributes ?? {};
      const team = { simulated: a.simulated?.BOOL === true, e2e: a.e2e?.BOOL === true, plan: a.plan?.S, analytics: { client_id: a.analytics?.M?.client_id?.S ?? null, session_id: a.analytics?.M?.session_id?.S ?? null } };
      await emitAnalytics({ ddb: ga4Ddb, PutCommand: Ga4PutCommand, getSecret: ga4Secret, teamId, team, event: "onboarding_step_completed", params: { step_name: "fub_connected", attempt_no: 1, onboarding_version: ONBOARDING_VERSION }, transition: "fub_connected" });
    }

    // 4b) Register the per-tenant FUB webhook so new inbound leads flow to us
    //     (KAN-13). Best-effort — a failure here must NOT fail the connection.
    //     One subscription per event: peopleCreated (new leads), plus
    //     peopleUpdated + textMessagesCreated (takeover pause / assignment).
    //     Reconnecting re-registers — FUB dedupes identical event+url pairs.
    const webhookIds = {};
    for (const ev of FUB_WEBHOOK_EVENTS) {
      try {
        const id = await registerFubWebhook({ accessToken: tok.access_token, sec, teamId, event: ev });
        if (id) webhookIds[ev] = String(id);
        console.log(JSON.stringify({ level: "INFO", event: "FUB_WEBHOOK_REGISTERED", teamId, fubEvent: ev, webhookId: id }));
      } catch (whErr) {
        console.error(JSON.stringify({ level: "ERROR", event: "FUB_WEBHOOK_REG_FAIL", teamId, fubEvent: ev, message: whErr?.message }));
      }
    }
    try {
      const legacyId = webhookIds.peopleCreated;
      await ddb.send(new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
        UpdateExpression: "SET fub_webhook_registered = :t, fub_webhook_ids = :ids" + (legacyId ? ", fub_webhook_id = :w" : ""),
        ExpressionAttributeValues: {
          ":t": { BOOL: true },
          ":ids": { M: Object.fromEntries(Object.entries(webhookIds).map(([k, v]) => [k, { S: v }])) },
          ...(legacyId ? { ":w": { S: legacyId } } : {}),
        },
      }));
    } catch (whErr) {
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_WEBHOOK_RECORD_FAIL", teamId, message: whErr?.message }));
    }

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
