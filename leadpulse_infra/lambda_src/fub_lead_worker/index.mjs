/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB LEAD WORKER  —  lambda_src/fub_lead_worker/index.mjs           (KAN-13)
 * ─────────────────────────────────────────────────────────────────────────────
 *  SQS consumer of the fub-events queue (fed by fub_webhook_receiver).
 *
 *  Events: peopleCreated (enroll, below), textMessagesCreated (human takeover
 *  → pause the AI for that lead), peopleUpdated (mirror assignment/stage;
 *  closed/trash pauses). See takeover.mjs.
 *
 *  For each peopleCreated event, for each resource id:
 *    1) Load the tenant (TEAM METADATA); skip if not OAuth-connected.
 *    2) Get a valid per-tenant access token (refresh if near-expiry).
 *    3) Re-fetch the person from FUB by id (notification → pull the truth).
 *    4) Fail closed unless the tenant's subscription is live (intake_rules.mjs),
 *       then run the provenance/tag gate (default-deny cold/imported/pre-connect).
 *    5) Dedup on the FUB person id (conditional put — at-least-once safe).
 *    6) Normalize → write the canonical LEAD record → enqueue to LEAD_QUEUE.
 *
 *  Returns ReportBatchItemFailures so only failed messages are retried.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  isGenuineInboundLead, normalizeFubPerson, dedupKey, matchedIntakeRule,
} from "./gate.mjs";
import { isTenantActive, isSenderApproved } from "./intake_rules.mjs"; // fail-closed subscription + sender-approval gates (pure/tested)
import {
  isFubTokenExpired, basicAuthHeader, buildRefreshForm, mergeRefreshedCreds, buildBearerHeaders,
} from "./fub.mjs";
import { buildConsentRecord } from "./consent.mjs"; // consent provenance (KAN-25, pure/tested)
import {
  classifyFubText, pauseItem, leadPauseParams, assignmentFromPerson, leadAssignmentParams,
  isClosedStage, fubTextMessageUrl, fubPersonUrl, PAUSE_REASONS,
} from "./takeover.mjs"; // human-takeover pause + FUB assignment mirror (pure/tested)
import { firstPhone, toE164 } from "./gate.mjs";
import { evaluateSourceConsent } from "./consent_policy.mjs"; // per-source consent policy (KAN-62, pure/tested)
import { simResourceKey, SIM_KINDS } from "./sim_store.mjs"; // dev-simulator tenants read mock FUB resources from TEAM#<id>#SIM (pure/tested)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm = new SecretsManagerClient({});
const sqs = new SQSClient({});

const TABLE_NAME = process.env.TABLE_NAME;
const LEAD_QUEUE_URL = process.env.LEAD_QUEUE_URL;
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const FUB_TOKEN_URL = "https://app.followupboss.com/oauth/token";
const REFRESH_BUFFER_S = 120;
const DEDUP_TTL_S = 7_776_000; // 90 days
const LEAD_TTL_S = 15_552_000; // 180-day hot window (KAN-69; archived to S3 on expiry)

let _sec = null, _secExp = 0;
async function getFubSecret() {
  if (_sec && Date.now() < _secExp) return _sec;
  _sec = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }))).SecretString || "{}");
  _secExp = Date.now() + 300_000;
  return _sec;
}

async function getTeam(teamId) {
  const r = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
  return r.Item || null;
}

// Refresh the tenant token server-to-server (works while the user is offline) and re-store it.
async function refreshToken(team, teamId, sec) {
  const creds = team.fub_oauth_credentials || {};
  if (!creds.refresh_token) throw new Error("FUB OAuth: no refresh_token");
  const resp = await fetch(FUB_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(sec.oauth_client_id, sec.oauth_client_secret),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: buildRefreshForm(creds.refresh_token),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`FUB token refresh ${resp.status}: ${t.slice(0, 150)}`);
  }
  const nowS = Math.floor(Date.now() / 1000);
  const updated = mergeRefreshedCreds(await resp.json(), creds, nowS);
  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET fub_oauth_credentials = :c, updated_at = :n",
    ExpressionAttributeValues: { ":c": updated, ":n": nowS },
  }));
  team.fub_oauth_credentials = updated; // keep the in-memory copy fresh for the rest of this batch
  console.log(JSON.stringify({ level: "INFO", event: "FUB_TOKEN_REFRESHED", teamId, ts: nowS }));
  return updated.access_token;
}

async function getValidToken(team, teamId, sec) {
  const creds = team.fub_oauth_credentials || {};
  if (!creds.access_token) throw new Error("FUB OAuth: no access_token on team");
  const nowS = Math.floor(Date.now() / 1000);
  if (isFubTokenExpired(creds, nowS, REFRESH_BUFFER_S)) return refreshToken(team, teamId, sec);
  return creds.access_token;
}

async function enrollPerson(person, team, teamId) {
  // Fail closed on subscription state, like ingest (402) and missed_call: a
  // tenant whose METADATA is missing a live state enrolls nothing. Ack, not
  // retry — a redelivery cannot change the tenant's state.
  if (!isTenantActive(team)) {
    console.log(JSON.stringify({
      level: "WARN", event: "FUB_LEAD_TENANT_INACTIVE", teamId,
      subscription_status: team?.subscription_status ?? null, fubId: String(person?.id ?? ""), ts: Date.now(),
    }));
    return;
  }

  // Sender approval (A2P 10DLC): until the tenant's own registration is live
  // and its number is attached, the AI could not text this lead anyway
  // (sms_provider.mjs sender_not_approved). Enrolling it now would only park a
  // lead the AI never greets, and texting it hours or days later — once the
  // carriers approve — would contradict "within minutes" and the no-backfill
  // promise. So: skip, ack (a redelivery cannot change the tenant), and log the
  // count so the dashboard/support can see leads arriving before activation.
  if (!isSenderApproved(team)) {
    console.log(JSON.stringify({
      level: "WARN", event: "FUB_LEAD_SKIPPED", reason: "sender_not_approved", teamId,
      a2p_status: team?.a2p_status ?? null, fubId: String(person?.id ?? ""), ts: Date.now(),
    }));
    return;
  }

  const rules = {
    allowSources: team.fub_intake_sources ?? [],
    allowTags: team.fub_intake_tags ?? [],
    excludeSources: team.fub_exclude_sources ?? undefined, // undefined → built-in default list
    excludeTags: team.fub_exclude_tags ?? [],
  };
  const connectedAtS = Number(team.fub_connected_at ?? 0);

  const verdict = isGenuineInboundLead(person, rules, connectedAtS);
  if (!verdict.enroll) {
    console.log(JSON.stringify({ level: "INFO", event: "FUB_LEAD_SKIPPED", teamId, reason: verdict.reason, fubId: String(person?.id ?? "") }));
    return;
  }

  const personId = String(person.id);
  const nowS = Math.floor(Date.now() / 1000);

  // Per-source consent verification (KAN-62): the FUB channel's registered
  // policy is proof-required with the provider event as proof — the re-fetched
  // person id pins the genuine inbound inquiry the gate just verified.
  // Alertable: wire a metric filter on event=CONSENT_POLICY_REJECT.
  const consent = evaluateSourceConsent("fub", { eventRef: personId });
  const intakeRule = matchedIntakeRule(person, rules); // evidence only — the gate above decided
  if (!consent.allow) {
    console.log(JSON.stringify({
      level: "WARN", event: "CONSENT_POLICY_REJECT", teamId,
      source: "fub", reason: consent.reason, fubId: personId, ts: Date.now(),
    }));
    return; // ack — rejected leads are not retried
  }

  // Dedup — conditional put fails if we've already enrolled this FUB person.
  try {
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { PK: dedupKey(teamId, personId), SK: "FUBDEDUP", expires_at: nowS + DEDUP_TTL_S },
      ConditionExpression: "attribute_not_exists(PK)",
    }));
  } catch (err) {
    if (err?.name === "ConditionalCheckFailedException") {
      console.log(JSON.stringify({ level: "INFO", event: "FUB_LEAD_DEDUP_SKIP", teamId, fubId: personId }));
      return;
    }
    throw err;
  }

  const norm = normalizeFubPerson(person, teamId);
  const nowIso = new Date().toISOString();

  // Canonical LEAD record — same PK/SK/shape the website-form path writes (ingest).
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: `TEAM#${teamId}#LEAD`,
      SK: norm.lead_id,
      lead_id: norm.lead_id,
      team_id: teamId,
      phone: norm.phone,
      name: norm.name,
      email: norm.email,
      source: norm.source,
      property_address: norm.property_address,
      price: norm.price,
      routing_status: "PENDING",
      fub_person_id: personId,
      created_at: nowIso,
      updated_at: nowIso,
      gsi1pk: `TEAM#${teamId}#LEAD`,
      gsi1sk: nowIso,
      expires_at: nowS + LEAD_TTL_S,
    },
  }));

  // KAN-69: lifetime counter — the dashboard "leads received" tile must not
  // decrease when leads age out of the 180-day hot window. Non-fatal.
  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "ADD leads_received_total :one",
    ExpressionAttributeValues: { ":one": 1 },
  })).catch((e) => console.log(JSON.stringify({ level: "WARN", event: "LEAD_COUNTER_FAIL", teamId, error: e.message, ts: Date.now() })));

  // Consent provenance (KAN-25/KAN-62): FUB doesn't pass verbatim text/IP, so
  // the proof is the provider event reference the policy verified above; the
  // basis comes from the FUB channel's registered policy.
  await ddb.send(new PutCommand({
    TableName: process.env.CONSENT_TABLE,
    Item: buildConsentRecord({
      teamId, leadId: norm.lead_id, phone: norm.phone, source: norm.source,
      basis: consent.basis, eventRef: consent.proof.eventRef, agentAttested: true,
      providerSource: person?.source ?? null, intakeRule,
    }),
  }));

  // Hand off to the AI pipeline.
  await sqs.send(new SendMessageCommand({ QueueUrl: LEAD_QUEUE_URL, MessageBody: JSON.stringify(norm) }));
  console.log(JSON.stringify({ level: "INFO", event: "FUB_LEAD_ENROLLED", teamId, fubId: personId, source: norm.source, intakeRule: intakeRule ? `${intakeRule.kind}:${intakeRule.value}` : null }));
}

// GET with the 401-refresh backstop (token died early → refresh once, retry).
async function fubGet(url, team, teamId, sec, sysName, sysKey) {
  let token = await getValidToken(team, teamId, sec);
  let resp = await fetch(url, { method: "GET", headers: buildBearerHeaders({ accessToken: token, sysName, sysKey }) });
  if (resp.status === 401) {
    token = await refreshToken(team, teamId, sec);
    resp = await fetch(url, { method: "GET", headers: buildBearerHeaders({ accessToken: token, sysName, sysKey }) });
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`FUB GET ${url} ${resp.status}: ${t.slice(0, 150)}`);
  }
  return resp.json();
}

// Pause the AI for one lead: PAUSE record (read by ai + outbox_flush) and the
// LEAD flag the dashboard shows. A lead FUB knows but we never enrolled has no
// LEAD row — the conditional update then no-ops and the PAUSE record is harmless.
async function pauseLead(teamId, phone, meta) {
  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: pauseItem(teamId, phone, meta) }));
  try {
    await ddb.send(new UpdateCommand(leadPauseParams(TABLE_NAME, teamId, phone, { reason: meta.reason })));
  } catch (e) {
    if (e.name !== "ConditionalCheckFailedException") throw e;
  }
  console.log(JSON.stringify({ level: "INFO", event: "FUB_TAKEOVER_PAUSED", teamId, reason: meta.reason, fubUserId: meta.fubUserId ?? "", ts: Date.now() }));
}

// textMessagesCreated: a human FUB user texted the lead → pause the AI.
async function handleTextCreated(id, team, teamId, getResource) {
  const tm = await getResource(SIM_KINDS.TEXT, id);
  const c = classifyFubText(tm, team);
  if (c.kind !== "human_outbound") {
    console.log(JSON.stringify({ level: "INFO", event: "FUB_TEXT_IGNORED", teamId, kind: c.kind, ts: Date.now() }));
    return;
  }
  await pauseLead(teamId, c.phone, { reason: PAUSE_REASONS.HUMAN_TEXT, fubUserId: c.fubUserId, fubTextId: String(id), personId: c.personId });
}

// peopleUpdated: mirror assignment + stage; a closed/trashed lead pauses too.
async function handlePersonUpdated(id, team, teamId, getResource) {
  const person = await getResource(SIM_KINDS.PERSON, id);
  const phone = toE164(firstPhone(person));   // LEAD keys are E.164 (gate.mjs normalizeFubPerson)
  if (!phone) return;
  const a = assignmentFromPerson(person);
  try {
    await ddb.send(new UpdateCommand(leadAssignmentParams(TABLE_NAME, teamId, phone, a)));
  } catch (e) {
    if (e.name !== "ConditionalCheckFailedException") throw e;
    return; // not one of our leads
  }
  console.log(JSON.stringify({ level: "INFO", event: "FUB_LEAD_ASSIGNMENT_SYNCED", teamId, fubUserId: a.fubUserId, stage: a.stage, ts: Date.now() }));
  if (isClosedStage(a.stage)) {
    await pauseLead(teamId, phone, { reason: PAUSE_REASONS.STAGE_CLOSED, personId: String(id) });
  }
}

async function processMessage(msg) {
  const { teamId, resourceIds = [] } = msg;
  const fubEvent = msg.event || "peopleCreated"; // pre-upgrade queue messages carry no event
  if (!teamId) throw new Error("message missing teamId");

  const team = await getTeam(teamId);
  if (!team) { console.warn(JSON.stringify({ level: "WARN", event: "FUB_WORKER_TEAM_NOT_FOUND", teamId })); return; }

  // Dev-simulator tenant: no FUB account. The webhook came from the simulator
  // Lambda (same HMAC path) and every resource it names is in TEAM#<id>#SIM.
  // Everything downstream (gate, consent, dedup, LEAD, AI) is the real path.
  const simulated = team.simulated === true;
  if (!simulated && (team.fub_auth_method !== "oauth" || !team.fub_oauth_credentials?.access_token)) {
    console.warn(JSON.stringify({ level: "WARN", event: "FUB_WORKER_NOT_OAUTH_CONNECTED", teamId }));
    return; // ack — nothing to do for this tenant
  }

  const getResource = simulated ? simResourceGetter(teamId) : await fubResourceGetter(team, teamId);

  for (const id of resourceIds) {
    if (fubEvent === "textMessagesCreated") { await handleTextCreated(id, team, teamId, getResource); continue; }
    if (fubEvent === "peopleUpdated")       { await handlePersonUpdated(id, team, teamId, getResource); continue; }
    if (fubEvent !== "peopleCreated") {
      console.log(JSON.stringify({ level: "INFO", event: "FUB_EVENT_IGNORED", teamId, fubEvent, ts: Date.now() }));
      continue;
    }
    const person = await getResource(SIM_KINDS.PERSON, id);
    await enrollPerson(person, team, teamId);
  }
}

// Real tenant: GET from FUB with the tenant's OAuth token (401 → refresh once).
async function fubResourceGetter(team, teamId) {
  const sec = await getFubSecret();
  const sysName = sec.x_system ?? sec.x_system_name ?? sec.system_name;
  const sysKey = sec.x_system_key ?? sec.system_key;
  return (kind, id) => fubGet(kind === SIM_KINDS.TEXT ? fubTextMessageUrl(id) : fubPersonUrl(id), team, teamId, sec, sysName, sysKey);
}

// Simulated tenant: the same resource, read from the tenant's SIM partition.
function simResourceGetter(teamId) {
  return async (kind, id) => {
    const r = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: simResourceKey(teamId, kind, id) }));
    if (!r.Item) throw new Error(`SIM ${kind} ${id} not found for ${teamId}`);
    if (!r.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");
    return r.Item.resource;
  };
}

export const handler = async (event) => {
  const batchItemFailures = [];
  for (const record of event?.Records ?? []) {
    try {
      await processMessage(JSON.parse(record.body));
    } catch (err) {
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_WORKER_FAIL", messageId: record.messageId, message: err?.message }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
