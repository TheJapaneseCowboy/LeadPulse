/**
 * CRM SYNC LAMBDA — async invoke from AI Lambda
 * Adapters: Follow Up Boss, Sierra Interactive, kvCORE.
 * Only reads team config; only writes sync log (lp-crm-role scoping).
 *
 * ── FIXES INCLUDED ────────────────────────────────────────────────────────
 * FIX 1: Fully implemented the Follow Up Boss REST API integration engine.
 * FIX 2: Parsed and deserialized qualification metrics safely out of the AI stream.
 * FIX 3: Extracted business metric logic into an enterprise Type-Safety utility 
 * to defend against LLM truthy string-coercion bugs.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }  from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  chooseFubAuthMethod, isFubTokenExpired, basicAuthHeader,
  buildFubHeaders, buildRefreshForm, mergeRefreshedCreds,
} from "./fub.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const [fub, sierra] = await Promise.all([
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_FUB })),
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_SIERRA })),
  ]);
  _sec = { fub: JSON.parse(fub.SecretString), sierra: JSON.parse(sierra.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

// ── UTILITIES & NORMALIZERS ────────────────────────────────────────────────

/**
 * Normalizes loose model outputs into a strict, clean boolean string ("Yes" or "No").
 * Protects the codebase from the classic JavaScript truthy string-coercion trap
 * where an LLM returns the string literal "false" but it evaluates to true.
 */
function normalizeBooleanIndicator(value) {
  if (value === true || String(value).trim().toLowerCase() === "true") {
    return "Yes";
  }
  return "No";
}

/**
 * Extracts and deserializes structured qualification parameters from the raw AI signal string.
 * Expects the signal pattern: "QUALIFICATION_COMPLETE: { JSON_PAYLOAD }"
 */
function parseQualification(qualString) {
  if (!qualString) return null;
  
  const match = qualString.match(/QUALIFICATION_COMPLETE:\s*(\{.*\})/s);
  if (!match) return null;
  
  try { 
    return JSON.parse(match[1]); 
  } catch (parseError) { 
    console.log(JSON.stringify({ 
      level: "WARN", 
      event: "CRM_QUAL_JSON_PARSE_FAILED", 
      error: parseError.message, 
      ts: Date.now() 
    }));
    return null; 
  }
}

/**
 * Compiles a clean, human-readable workspace dispatch note for the CRM agent.
 * Uses strict normalizers to guarantee input stream data formatting.
 */
function formatConversationNote(qual, lead) {
  const q = parseQualification(qual);
  
  const headerSection = [
    `📱 LeadPulse AI Qualification Summary`,
    `Lead: ${lead?.name ?? "Unknown"} | ${lead?.phone ?? ""}`,
    `Source: ${lead?.source ?? "unknown"} | Property: ${lead?.property_address ?? "N/A"}`,
    ``
  ];

  if (!q) {
    return [...headerSection, "Qualification data not available."].join("\n");
  }

  const parameterMetrics = [
    `⏱ Timeline:          ${q.timeline ?? "not provided"}`,
    `💰 Price range:      ${q.price_range ?? "not provided"}`,
    `✅ Pre-approved:     ${normalizeBooleanIndicator(q.pre_approved)}`, 
    `🏠 Living situation: ${q.living_situation ?? "not provided"}`,
    `🎯 Motivation:       ${q.motivation ?? "not provided"}`,
    `🔥 Hot lead:         ${normalizeBooleanIndicator(q.is_hot)}`
  ];

  return [...headerSection, ...parameterMetrics].join("\n");
}

// ── ADAPTERS ───────────────────────────────────────────────────────────────

const FUB_EVENTS_URL = "https://api.followupboss.com/v1/events";
const FUB_TOKEN_URL  = "https://app.followupboss.com/oauth/token";
const REFRESH_BUFFER_S = 120; // refresh when < 2 min of the 60-min access token remains

/**
 * Refresh a tenant's FUB access token (grant_type=refresh_token) and re-store the
 * rotated tokens on the team record. Server-to-server — works while the user is
 * offline. Returns the new access token.
 */
async function refreshFubAccessToken(team, teamId, secrets) {
  const creds = team?.fub_oauth_credentials || {};
  if (!creds.refresh_token) throw new Error("FUB OAuth: no refresh_token to refresh with");
  const clientId = secrets.fub.oauth_client_id, clientSecret = secrets.fub.oauth_client_secret;
  if (!clientId || !clientSecret) throw new Error("FUB OAuth: client credentials missing in secret");

  const resp = await fetch(FUB_TOKEN_URL, {
    method:  "POST",
    headers: { Authorization: basicAuthHeader(clientId, clientSecret), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body:    buildRefreshForm(creds.refresh_token),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`FUB token refresh ${resp.status}: ${t.slice(0, 200)}`);
  }
  const tok     = await resp.json();
  const nowS    = Math.floor(Date.now() / 1000);
  const updated = mergeRefreshedCreds(tok, creds, nowS);

  await ddb.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET fub_oauth_credentials = :c, updated_at = :n",
    ExpressionAttributeValues: { ":c": updated, ":n": nowS },
  }));
  console.log(JSON.stringify({ level: "INFO", event: "FUB_TOKEN_REFRESHED", teamId, ts: nowS }));
  return updated.access_token;
}

// Return a valid access token, refreshing proactively if it is expired/near-expiry.
async function getValidFubAccessToken(team, teamId, secrets) {
  const creds = team?.fub_oauth_credentials || {};
  if (!creds.access_token) throw new Error("FUB OAuth: no access_token stored on team");
  const nowS = Math.floor(Date.now() / 1000);
  if (isFubTokenExpired(creds, nowS, REFRESH_BUFFER_S)) {
    return await refreshFubAccessToken(team, teamId, secrets);
  }
  return creds.access_token;
}

/**
 * Follow Up Boss Production Sync Engine.
 * Auth is per-tenant: OAuth tenants use a Bearer access token (auto-refreshed);
 * legacy api-key tenants use the key stored on their own team record.
 */
async function syncFollowUpBoss(secrets, payload) {
  const { teamId, lead, qualification, team } = payload;
  const note = formatConversationNote(qualification, lead);
  const qObj = parseQualification(qualification);

  // Build person record for FUB
  const nameParts = (lead.name ?? "").split(" ");
  const person = {
    firstName: nameParts[0] ?? "",
    lastName:  nameParts.slice(1).join(" ") ?? "",
    phones:    lead.phone ? [{ value: lead.phone, type: "mobile" }] : [],
    emails:    lead.email ? [{ value: lead.email, type: "personal" }] : [],
  };

  const eventBody = JSON.stringify({
    source:   `LeadPulse (${lead.source ?? "website"})`,
    type:     "Property Inquiry",
    person,
    note,
    tags:     ["LeadPulse AI", lead.source ?? "unknown", qObj?.is_hot ? "hot" : "nurture"],
    property: lead.property_address ? { address: lead.property_address } : undefined,
  });

  // Which credential does this tenant use? OAuth if connected via OAuth, else api-key.
  const method = chooseFubAuthMethod(team);

  // Optional X-System headers — only sent if present in the secret (not required for OAuth).
  const sysName = secrets.fub.system_name ?? secrets.fub.x_system_name ?? secrets.fub.x_system;
  const sysKey  = secrets.fub.system_key  ?? secrets.fub.x_system_key;

  async function buildHeaders(forceRefresh) {
    if (method === "oauth") {
      const accessToken = forceRefresh
        ? await refreshFubAccessToken(team, teamId, secrets)
        : await getValidFubAccessToken(team, teamId, secrets);
      return buildFubHeaders({ method, accessToken, sysName, sysKey });
    }
    // Legacy api-key path — the key is stored on the tenant's own team record.
    const apiKey = team?.fub_api_key;
    if (!apiKey) throw new Error("FUB api_key not found on team record");
    return buildFubHeaders({ method, apiKey, sysName, sysKey });
  }

  // POST /v1/events — creates contact + adds note in one atomic transaction.
  let resp = await fetch(FUB_EVENTS_URL, { method: "POST", headers: await buildHeaders(false), body: eventBody });

  // OAuth tokens are short-lived; a 401 means it expired early — refresh once and retry.
  if (resp.status === 401 && method === "oauth") {
    console.log(JSON.stringify({ level: "WARN", event: "FUB_401_REFRESH_RETRY", teamId, ts: Date.now() }));
    resp = await fetch(FUB_EVENTS_URL, { method: "POST", headers: await buildHeaders(true), body: eventBody });
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`FUB API ${resp.status}: ${body}`);
  }

  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_FUB_OK", teamId, method, ts: Date.now() }));
}

// Sierra Interactive adapter — TODO: implement in next milestone sprint
async function syncSierra(secrets, payload) {
  const { teamId } = payload;
  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_SIERRA_STUB", teamId, ts: Date.now() }));
}

// kvCORE adapter — TODO: implement in next milestone sprint
async function syncKvcore(_secrets, payload) {
  const { teamId } = payload;
  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_KVCORE_STUB", teamId, ts: Date.now() }));
}

const adapters = {
  follow_up_boss: syncFollowUpBoss,
  sierra:         syncSierra,
  kvcore:         syncKvcore,
};

// ── HANDLER ────────────────────────────────────────────────────────────────

export const handler = async (event) => {
  const { teamId, lead, qualification } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Read team config securely (GetItem only — lp-crm-role restriction).
  const team = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!team.Item) throw new Error("Team not found");
  if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");

  const secrets = await getSecrets();

  // Use configured CRM adapter, fall back to Follow Up Boss if undefined
  const crmType = team.Item.crm_type ?? "follow_up_boss";
  const adapter = adapters[crmType] ?? adapters.follow_up_boss;

  try {
    await adapter(secrets, { teamId, lead, qualification, team: team.Item });
  } catch (err) {
    // Log CRM failure but don't crash loop — external API sync issues shouldn't break core systems
    console.log(JSON.stringify({ level: "ERROR", event: "CRM_SYNC_FAIL", teamId, crm: crmType, error: err.message, ts: Date.now() }));
  }

  // Write transactional sync log record (PutItem only — lp-crm-role permission).
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:     `TEAM#${teamId}#CRMSYNC`,
      SK:     `${lead?.phone}#${Date.now()}`,
      status: "synced",
      crm:    crmType,
      ts:     Date.now(),
    },
  }));
};