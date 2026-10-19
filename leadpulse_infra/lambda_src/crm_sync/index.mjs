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
 *
 * ── KAN-20: FULL WRITE-BACK, IDEMPOTENT + RETRIED ─────────────────────────
 * - The AI lambda now passes the full qualifying transcript in the invoke
 *   payload (this role has GetItem only — no Query on CONV history).
 * - The FUB note carries lead + qualification + appointment + transcript;
 *   when an appointment is present it is ALSO synced via /v1/appointments.
 * - Idempotent: a deterministic marker record (TEAM#<id>#CRMSYNC /
 *   KEY#<hash>) is checked before and written after a successful sync, so
 *   Lambda async re-deliveries never double-post to the tenant's CRM.
 * - Resilient: transient CRM errors (network, 408/425/429, 5xx) are retried
 *   in-lambda with backoff, then rethrown so the Lambda async-invoke retry
 *   (built-in, no new infra) re-runs the sync later. Permanent errors are
 *   logged loudly and NOT retried. The sync log now records the real status.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }  from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  chooseFubAuthMethod, isFubTokenExpired, basicAuthHeader,
  buildFubHeaders, buildRefreshForm, mergeRefreshedCreds,
} from "./fub.mjs";
import {
  buildWritebackNote, buildFubEventBody, buildFubAppointmentBody,
  normalizeAppointment, extractFubPersonId,
  deriveIdempotencyKey, isRetryableSyncError,
} from "./writeback.mjs";
import { FUB_TEXT_MESSAGES_URL, selectTextLogEntries, textLogMarkerItem, buildFubTextMessageBody } from "./textlog.mjs"; // FUB text-timeline mirror (pure, tested)
import { simTimelineItem, simFubResponse } from "./sim_store.mjs"; // dev-simulator tenants: FUB writes land in TEAM#<id>#SIM (pure, tested)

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

// ── ADAPTERS ───────────────────────────────────────────────────────────────
// (Note/qualification/transcript formatting lives in ./writeback.mjs — pure,
// node-builtins-only, unit-tested in CI.)

const FUB_EVENTS_URL = "https://api.followupboss.com/v1/events";
const FUB_APPTS_URL  = "https://api.followupboss.com/v1/appointments";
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
 *
 * Writes the FULL package (KAN-20): contact + note carrying qualification,
 * appointment, and the entire qualifying transcript via POST /v1/events, then
 * — when an appointment exists — the appointment itself via /v1/appointments.
 * Returns "synced" | "synced_partial" (partial = events OK, appointment not).
 */
// Per-tenant FUB poster: auth method, X-System headers, 401-refresh backstop.
// Shared by the qualification write-back and the text-timeline mirror.
function fubClient(secrets, team, teamId) {
  if (team?.simulated === true) return simFubClient(teamId);
  const method = chooseFubAuthMethod(team);
  const sysName = secrets.fub.system_name ?? secrets.fub.x_system_name ?? secrets.fub.x_system;
  const sysKey  = secrets.fub.system_key  ?? secrets.fub.x_system_key;

  async function buildHeaders(forceRefresh) {
    if (method === "oauth") {
      const accessToken = forceRefresh
        ? await refreshFubAccessToken(team, teamId, secrets)
        : await getValidFubAccessToken(team, teamId, secrets);
      return buildFubHeaders({ method, accessToken, sysName, sysKey });
    }
    const apiKey = team?.fub_api_key;
    if (!apiKey) throw new Error("FUB api_key not found on team record");
    return buildFubHeaders({ method, apiKey, sysName, sysKey });
  }

  async function post(url, body) {
    let resp = await fetch(url, { method: "POST", headers: await buildHeaders(false), body });
    if (resp.status === 401 && method === "oauth") {
      console.log(JSON.stringify({ level: "WARN", event: "FUB_401_REFRESH_RETRY", teamId, ts: Date.now() }));
      resp = await fetch(url, { method: "POST", headers: await buildHeaders(true), body });
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const err  = new Error(`FUB API ${resp.status}: ${text}`);
      err.status = resp.status;
      throw err;
    }
    return resp;
  }

  /** True when this tenant has any usable FUB credential. */
  const connected = method === "oauth"
    ? Boolean(team?.fub_oauth_credentials?.access_token)
    : Boolean(team?.fub_api_key);

  return { method, post, connected };
}

// Dev-simulator tenant: every FUB write becomes a TIMELINE row in the tenant's
// SIM partition (the dashboard reads it back as "what FUB would show"). Same
// call sites as the real client; nothing leaves AWS.
function simFubClient(teamId) {
  let seq = 0;
  async function post(url, body) {
    const item = simTimelineItem({ teamId, url, body, seq: seq++ });
    await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: item }));
    console.log(JSON.stringify({ level: "INFO", event: "SIM_CRM_CAPTURED", teamId, kind: item.kind, ts: Date.now() }));
    return simFubResponse(item.payload);
  }
  return { method: "simulated", post, connected: true };
}

async function syncFollowUpBoss(secrets, payload) {
  const { teamId, lead, qualification, transcript, appointment, team } = payload;

  const appt = normalizeAppointment(appointment);
  const note = buildWritebackNote({ qualification, lead, transcript, appointment: appt });
  const eventBody = JSON.stringify(buildFubEventBody({ lead, qualification, note }));

  const { method, post: fubPost, connected } = fubClient(secrets, team, teamId);
  if (!connected) {
    // Same guard the text-timeline mirror has had: a tenant that never
    // connected Follow Up Boss (or whose token is gone) used to throw here on
    // every qualification and burn the retry budget. Skip, log, no retry.
    console.log(JSON.stringify({ level: "WARN", event: "CRM_SYNC_SKIP_NOT_CONNECTED", teamId, method, ts: Date.now() }));
    return "skipped_not_connected";
  }

  // POST /v1/events — creates/dedupes contact + adds the full note in one call.
  const eventsResp = await fubPost(FUB_EVENTS_URL, eventBody);

  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_FUB_OK", teamId, method, ts: Date.now() }));

  // Appointment branch (defensive — booking hasn't shipped yet, so `appt` is
  // usually null; when upstream starts passing one, it syncs with zero changes
  // here). Appointment failure does NOT throw: rethrowing would re-run the
  // events POST on retry and duplicate the note in the tenant's CRM. It is
  // logged as ERROR and surfaced via the "synced_partial" sync-log status.
  if (appt) {
    try {
      const eventsJson = await eventsResp.json().catch(() => null);
      const personId   = extractFubPersonId(eventsJson);
      if (!personId) {
        console.log(JSON.stringify({ level: "ERROR", event: "CRM_SYNC_FUB_APPT_NO_PERSON_ID", teamId, ts: Date.now() }));
        return "synced_partial";
      }
      const apptBody = JSON.stringify(buildFubAppointmentBody({ appointment: appt, lead, personId }));
      await fubPost(FUB_APPTS_URL, apptBody);
      console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_FUB_APPT_OK", teamId, personId, ts: Date.now() }));
    } catch (apptErr) {
      console.log(JSON.stringify({ level: "ERROR", event: "CRM_SYNC_FUB_APPT_FAIL", teamId, error: apptErr.message, ts: Date.now() }));
      return "synced_partial";
    }
  }

  return "synced";
}

// Sierra Interactive adapter — TODO: implement in next milestone sprint
async function syncSierra(secrets, payload) {
  const { teamId } = payload;
  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_SIERRA_STUB", teamId, ts: Date.now() }));
}

// ── Text-timeline mirror (takeover PR): every AI SMS turn → FUB textMessages ──
// Log-only (FUB cannot send through this endpoint). Per-entry idempotency
// markers make async re-invokes safe. Never throws: a timeline gap is logged,
// never retried into duplicates.
async function logFubTexts(secrets, { teamId, lead, leadId, entries, team }) {
  const client = fubClient(secrets, team, teamId);
  if (!client.connected) {
    console.log(JSON.stringify({ level: "INFO", event: "CRM_TEXT_LOG_SKIP_NOT_CONNECTED", teamId, ts: Date.now() }));
    return;
  }
  const phone = lead?.phone;
  let personId = lead?.fub_person_id;
  if (!personId && phone) {
    // Reply turns (ingest → ai) carry only the phone; the LEAD row has the FUB id.
    const row = await ddb.send(new GetCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}#LEAD`, SK: leadId ?? `LEAD#${phone}` },
    }));
    if (row.Item && !row.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");
    personId = row.Item?.fub_person_id;
  }
  if (!personId || !phone) {
    console.log(JSON.stringify({ level: "INFO", event: "CRM_TEXT_LOG_SKIP_NO_PERSON", teamId, ts: Date.now() }));
    return;
  }
  const teamNumber = team?.twilio_number ?? "";
  let posted = 0, skipped = 0, failed = 0;
  for (const entry of selectTextLogEntries(entries)) {
    const marker = textLogMarkerItem(teamId, phone, entry);
    const seen = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: marker.PK, SK: marker.SK } }));
    if (seen.Item) { skipped++; continue; }
    try {
      await client.post(FUB_TEXT_MESSAGES_URL, JSON.stringify(buildFubTextMessageBody(entry, { personId, teamNumber, leadPhone: phone })));
      await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: marker }));
      posted++;
    } catch (err) {
      failed++;
      console.log(JSON.stringify({ level: "ERROR", event: "CRM_TEXT_LOG_FAIL", teamId, direction: entry.direction, error: err.message, ts: Date.now() }));
    }
  }
  console.log(JSON.stringify({ level: "INFO", event: "CRM_TEXT_LOG_DONE", teamId, posted, skipped, failed, ts: Date.now() }));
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

// In-lambda retry budget for transient CRM errors. Beyond this the error is
// rethrown so the Lambda async-invoke retry (built-in — this function is
// invoked with InvocationType "Event") re-runs the whole sync later; the
// idempotency marker guarantees a completed sync is never re-posted.
const MAX_SYNC_ATTEMPTS = 3;
const RETRY_BASE_MS     = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const handler = async (event) => {
  const { teamId, lead, qualification, transcript, appointment } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Read team config securely (GetItem only — lp-crm-role restriction).
  const team = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!team.Item) throw new Error("Team not found");
  if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");

  // ── Text-timeline mirror — a separate, lighter contract from the ai Lambda ──
  if (Array.isArray(event.text_log)) {
    if ((team.Item.crm_type ?? "follow_up_boss") !== "follow_up_boss") return;
    const secrets = await getSecrets();
    await logFubTexts(secrets, { teamId, lead, leadId: event.lead_id, entries: event.text_log, team: team.Item });
    return;
  }

  // ── Idempotency gate (KAN-20) ─────────────────────────────────────────────
  // One deterministic key per (tenant, lead, qualification event). Async
  // re-deliveries and our own rethrow-retries land on the same key, so a
  // sync that already completed is skipped instead of double-posting.
  const idemKey   = deriveIdempotencyKey({ teamId, phone: lead?.phone, qualification });
  const syncLogPK = `TEAM#${teamId}#CRMSYNC`;
  const marker = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: syncLogPK, SK: `KEY#${idemKey}` },
  }));
  if (marker.Item) {
    if (!marker.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");
    if (String(marker.Item.status ?? "").startsWith("synced")) {
      console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_SKIP_DUPLICATE", teamId, idempotency_key: idemKey, ts: Date.now() }));
      return;
    }
  }

  const secrets = await getSecrets();

  // Use configured CRM adapter, fall back to Follow Up Boss if undefined
  const crmType = team.Item.crm_type ?? "follow_up_boss";
  const adapter = adapters[crmType] ?? adapters.follow_up_boss;

  const payload = { teamId, lead, qualification, transcript, appointment, team: team.Item };

  let status = null, lastErr = null;
  for (let attempt = 1; attempt <= MAX_SYNC_ATTEMPTS; attempt++) {
    try {
      status = (await adapter(secrets, payload)) ?? "synced";
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (isRetryableSyncError(err) && attempt < MAX_SYNC_ATTEMPTS) {
        console.log(JSON.stringify({ level: "WARN", event: "CRM_SYNC_RETRY", teamId, crm: crmType, attempt, error: err.message, ts: Date.now() }));
        await sleep(RETRY_BASE_MS * attempt);
        continue;
      }
      break;
    }
  }

  if (lastErr) {
    // Loud, structured failure — never silently dropped (KAN-20 AC).
    console.log(JSON.stringify({ level: "ERROR", event: "CRM_SYNC_FAIL", teamId, crm: crmType, error: lastErr.message, idempotency_key: idemKey, ts: Date.now() }));
    status = "failed";
  }

  // Write transactional sync log record (PutItem only — lp-crm-role permission)
  // with the REAL outcome (previously always "synced", even on failure).
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:     syncLogPK,
      SK:     `${lead?.phone}#${Date.now()}`,
      status,
      crm:    crmType,
      idempotency_key: idemKey,
      ...(lastErr ? { error: lastErr.message } : {}),
      ts:     Date.now(),
    },
  }));

  if (lastErr) {
    // Transient after all in-lambda attempts → rethrow so Lambda's built-in
    // async retry re-invokes us (idempotency marker prevents double-posting).
    // Permanent errors stay swallowed: retrying a 4xx cannot succeed.
    if (isRetryableSyncError(lastErr)) throw lastErr;
    return;
  }

  // Success — persist the idempotency marker so any re-delivery is a no-op.
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:         syncLogPK,
      SK:         `KEY#${idemKey}`,
      status,
      crm:        crmType,
      lead_phone: lead?.phone,
      ts:         Date.now(),
    },
  }));
};