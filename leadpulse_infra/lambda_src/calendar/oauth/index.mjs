/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  GOOGLE CALENDAR OAUTH  —  lambda_src/calendar/oauth/index.mjs        (KAN-17)
 * ─────────────────────────────────────────────────────────────────────────────
 *  Two routes on one function:
 *
 *  POST /v1/calendar/google/oauth/start      (authorized — agent is logged in)
 *      → mint a one-time state bound to {teamId, agentId}, return the Google
 *        consent URL as JSON. The dashboard SPA then redirects the browser to it.
 *
 *  GET  /v1/calendar/google/oauth/callback   (public — Google redirects here)
 *      → validate+consume state, exchange the code for tokens, read the agent's
 *        calendar timeZone (calendars/primary), store creds + tz + calendarId on
 *        the AGENT record (encrypted at rest by the table CMK), 302 to dashboard.
 *
 *  Timezone comes straight from Google Calendar (no geocoding): the agent tz
 *  drives slot generation; the lead tz defaults to it and the AI confirms.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import crypto from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  buildAuthorizeUrl, buildTokenExchangeForm, credsFromTokenResponse,
  isStateExpired, validateCallback, GOOGLE_TOKEN_URL,
} from "./google.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm = new SecretsManagerClient({});

const TABLE_NAME = process.env.TABLE_NAME;
const SECRET_CAL_GOOGLE = process.env.SECRET_CAL_GOOGLE || "leadpulse/calendar/google";
const REDIRECT_URI = process.env.GCAL_REDIRECT_URI || "https://api.appointmentturn.com/v1/calendar/google/oauth/callback";
const DASHBOARD_URL = process.env.DASHBOARD_URL || "https://app.appointmentturn.com/dashboard";
const CALENDAR_GET_URL = "https://www.googleapis.com/calendar/v3/calendars/primary";

let _sec = null, _exp = 0;
async function getGoogleSecret() {
  if (_sec && Date.now() < _exp) return _sec;
  _sec = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CAL_GOOGLE }))).SecretString || "{}");
  _exp = Date.now() + 300_000;
  return _sec;
}

// Tenant + agent identity from the Lambda authorizer context. Keys vary by
// authorizer config, so read the common shapes with fallbacks.
function identityFrom(event) {
  const a = event?.requestContext?.authorizer ?? {};
  const ctx = a.lambda ?? a ?? {};
  const teamId = ctx.tenant_id ?? ctx.team_id ?? ctx.teamId ?? ctx["custom:team_id"] ?? null;
  const agentId = ctx.sub ?? ctx.agent_id ?? ctx.agentId ?? ctx.principalId ?? null;
  return { teamId, agentId };
}

function json(statusCode, body) {
  return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
}
function redirect(qs) {
  return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}?${qs}` } };
}

async function handleStart(event) {
  const { teamId, agentId } = identityFrom(event);
  if (!teamId || !agentId) {
    console.warn(JSON.stringify({ level: "WARN", event: "GCAL_START_NO_IDENTITY" }));
    return json(401, { error: "unauthorized" });
  }
  const sec = await getGoogleSecret();
  if (!sec.client_id) {
    console.error(JSON.stringify({ level: "ERROR", event: "GCAL_NO_CLIENT_ID" }));
    return json(500, { error: "server_config" });
  }

  const state = crypto.randomBytes(24).toString("hex");
  const nowS = Math.floor(Date.now() / 1000);
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: { PK: `STATE#${state}`, SK: "GCAL_OAUTH", team_id: teamId, agent_id: agentId, expires_at: nowS + 600 },
  }));

  const authorize_url = buildAuthorizeUrl({ clientId: sec.client_id, redirectUri: REDIRECT_URI, state });
  console.log(JSON.stringify({ level: "INFO", event: "GCAL_OAUTH_START", teamId, ts: nowS }));
  return json(200, { authorize_url });
}

async function handleCallback(event) {
  const q = event?.queryStringParameters || {};
  const paramErr = validateCallback(q);
  if (paramErr) return redirect(`gcal_error=${paramErr}`);

  try {
    // 1) Validate + consume the one-time state.
    const stateRes = await ddb.send(new GetCommand({
      TableName: TABLE_NAME, Key: { PK: `STATE#${q.state}`, SK: "GCAL_OAUTH" },
    }));
    if (!stateRes.Item) return redirect("gcal_error=invalid_state");
    const teamId = stateRes.Item.team_id;
    const agentId = stateRes.Item.agent_id;
    if (!teamId || !agentId) return redirect("gcal_error=invalid_state");
    if (isStateExpired(stateRes.Item.expires_at, Math.floor(Date.now() / 1000))) {
      return redirect("gcal_error=state_expired");
    }

    // 2) Exchange the code for tokens.
    const sec = await getGoogleSecret();
    const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: buildTokenExchangeForm({
        code: q.code, clientId: sec.client_id, clientSecret: sec.client_secret, redirectUri: REDIRECT_URI,
      }),
    });
    if (!tokenResp.ok) {
      const t = await tokenResp.text().catch(() => "");
      console.error(JSON.stringify({ level: "ERROR", event: "GCAL_TOKEN_EXCHANGE_FAIL", status: tokenResp.status, body: t.slice(0, 200) }));
      return redirect("gcal_error=token_exchange");
    }
    const tok = await tokenResp.json();
    if (!tok.access_token) return redirect("gcal_error=token_exchange");
    const nowS = Math.floor(Date.now() / 1000);
    const creds = credsFromTokenResponse(tok, nowS);

    // 3) Read the calendar's timeZone (the agent tz) straight from Google.
    let timeZone = null;
    try {
      const calResp = await fetch(CALENDAR_GET_URL, { headers: { Authorization: `Bearer ${creds.access_token}`, Accept: "application/json" } });
      if (calResp.ok) timeZone = (await calResp.json())?.timeZone ?? null;
    } catch { /* tz is best-effort; can be set later */ }

    // 4) Store creds + tz + calendarId on the AGENT record (CMK-encrypted at rest).
    const credsMap = {
      access_token: creds.access_token, token_type: creds.token_type, scope: creds.scope, obtained_at: creds.obtained_at,
    };
    if (creds.refresh_token) credsMap.refresh_token = creds.refresh_token;
    if (creds.expires_at) credsMap.expires_at = creds.expires_at;

    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
      UpdateExpression: "SET gcal_credentials = :c, gcal_calendar_id = :cal, gcal_connected_at = :n, updated_at = :n"
        + (timeZone ? ", gcal_timezone = :tz" : ""),
      ExpressionAttributeValues: timeZone
        ? { ":c": credsMap, ":cal": "primary", ":n": nowS, ":tz": timeZone }
        : { ":c": credsMap, ":cal": "primary", ":n": nowS },
    }));

    // 5) Consume the one-time state, then redirect.
    await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: `STATE#${q.state}`, SK: "GCAL_OAUTH" } })).catch(() => {});
    console.log(JSON.stringify({ level: "INFO", event: "GCAL_CONNECTED", teamId, timeZone, ts: nowS }));
    return redirect("gcal_connected=1");
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "GCAL_CB_ERROR", message: err?.message }));
    return redirect("gcal_error=server_error");
  }
}

export const handler = async (event) => {
  const path = event?.rawPath || event?.requestContext?.http?.path || "";
  if (path.endsWith("/callback")) return handleCallback(event);
  if (path.endsWith("/start")) return handleStart(event);
  return json(404, { error: "not_found" });
};
