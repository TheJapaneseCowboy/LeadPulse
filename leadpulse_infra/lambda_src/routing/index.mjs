/**
 * ROUTING LAMBDA — LPP engine (Master Doc §8)
 * Builds eligible pool (score >= 4.0), advances pointer atomically,
 * dispatches claim-link JWT to selected agent, sets 3-min escalation timer.
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: Agent claim-link SMS was a TODO comment. The routing engine correctly
 *         selected the agent and signed the JWT, but never sent the SMS.
 *         Agents received zero notifications. The 3-minute escalation timer
 *         was firing but the lead was always PENDING because no agent ever
 *         knew to claim it. Implemented Twilio SMS send to selected agent.
 *
 * FIX 2: Team METADATA was never fetched in this Lambda. The team's
 *         twilio_number is needed to send the claim SMS (From field).
 *         Added GetCommand to fetch team config before SMS send.
 *
 * FIX 3: Agent phone_number field was referenced as selected.phone_number
 *         but the DynamoDB agent record uses phone_number as the attribute
 *         name. Added guard to log and skip if missing rather than throw.
 *
 * KAN-19: Solo-tenant handoff. Provisioning seeds no AGENT# roster rows for a
 *         solo tenant, so the empty pool fell into the red-zone blast and
 *         "notified" zero agents — qualified leads silently died. The handoff
 *         decision now lives in ./handoff.mjs (pure, tested): an EMPTY roster
 *         routes to the broker on TEAM METADATA (broker_phone) as the implicit
 *         sole active agent, with the same claim JWT + SMS + 3-min escalation
 *         contract. Multi-agent behavior is unchanged.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, GetCommand, ScanCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";                               // FIX 1 — import Twilio
import { makeSmsSender } from "./sms_provider.mjs";        // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { withStatusCallback } from "./delivery.mjs";   // every real send carries the Twilio statusCallback (pure, tested)
import { signToken as signClaimToken } from "./jwt.mjs";   // claim-token signing (pure, tested)
import { decayScore, leadIdFor }       from "./lpp.mjs";   // LPP helpers (pure, tested)
import { selectHandoff, buildClaimSms, claimUrlFor, nextStepFrom, dispatchGuardParams, dispatchGuardReleaseParams, pointerCasParams, POINTER_CAS_MAX_ATTEMPTS, hotDecision, qualificationUpdateParams } from "./handoff.mjs"; // KAN-19 handoff decision + dispatch guard (pure, tested)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const [t, j] = await Promise.all([
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO })),
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_JWT })),
  ]);
  _sec = { twilio: JSON.parse(t.SecretString), jwt: JSON.parse(j.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

export const handler = async (event) => {
  // ── D-5: weekly LPP decay (EventBridge) ──────────────────────────────────
  // The lpp-decay rule sends {action:"lpp_decay"} on cron(Mon 00:00 UTC). This is
  // an ADMIN SWEEP across ALL teams — a documented Law-2 exception (not a
  // tenant-scoped request; see runWeeklyDecay below).
  if (event?.action === "lpp_decay"
      || event?.["detail-type"] === "Scheduled Event"
      || event?.source === "aws.events") {
    return runWeeklyDecay();
  }

  const { teamId, lead, lead_id, aiText } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Explicit-request handoff: the lead asked for a call / showing / booking
  // and the model put it in the marker payload's `next_step`. Carried into
  // the claim SMS so the agent knows what to do on claim. Null when absent.
  const nextStep = nextStepFrom(aiText);

  // D-3: use the canonical lead_id threaded from ingest → ai; never re-mint.
  // Deterministic phone-derived fallback keeps it consistent if the field is absent.
  const leadId = lead_id ?? leadIdFor(lead.phone);

  // FIX 2 — fetch team METADATA to get twilio_number for the From field
  const teamRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!teamRes.Item) throw new Error("Team not found — failing closed");
  // Law 8: post-read ownership check
  if (!teamRes.Item.PK.startsWith(`TEAM#${teamId}`))
    throw new Error("TenantViolation");

  // T3: store the qualification on the LEAD row (the dashboard drawer reads
  // it; FUB got it in the note already) and page only when the lead is hot.
  // Persistence never blocks a handoff: a failed write is logged and the
  // decision still runs. The hold is before the dispatch guard on purpose —
  // a lead held as "not ready" today is paged by a later hot turn.
  const decision = hotDecision(aiText);
  if (decision.qualification) {
    try {
      await ddb.send(new UpdateCommand(qualificationUpdateParams({ tableName: process.env.TABLE_NAME, teamId, leadId, qualification: decision.qualification })));
    } catch (err) {
      const event = err?.name === "ConditionalCheckFailedException" ? "ROUTING_QUAL_LEAD_MISSING" : "ROUTING_QUAL_PERSIST_FAIL";
      console.log(JSON.stringify({ level: "WARN", event, teamId, leadId, error: err.message, ts: Date.now() }));
    }
  } else if (aiText !== undefined) {
    console.log(JSON.stringify({ level: "WARN", event: "ROUTING_QUAL_UNPARSEABLE", teamId, leadId, ts: Date.now() }));
  }
  if (!decision.hot) {
    console.log(JSON.stringify({ level: "INFO", event: "ROUTING_SKIP_NOT_HOT", teamId, leadId, reason: decision.reason, ts: Date.now() }));
    return { ok: true, skipped: "not_hot" };
  }

  // Dispatch guard (launch hardening): exactly one dispatch per lead. The ai
  // lambda invokes us on every turn the model repeats QUALIFICATION_COMPLETE;
  // a CLAIMED or already-dispatched lead must not page anyone again. Pure
  // params (handoff.mjs); ConditionalCheckFailed == "someone already did this".
  try {
    await ddb.send(new UpdateCommand(dispatchGuardParams({ tableName: process.env.TABLE_NAME, teamId, leadId })));
  } catch (err) {
    if (err?.name === "ConditionalCheckFailedException") {
      console.log(JSON.stringify({ level: "INFO", event: "ROUTING_SKIP_ALREADY_DISPATCHED", teamId, leadId, ts: Date.now() }));
      return { ok: true, skipped: "already_dispatched" };
    }
    throw err;
  }

  try {
    return await dispatchOnce({ teamId, leadId, lead, teamRes, nextStep });
  } catch (err) {
    // Dispatch failed after we claimed the guard (Twilio/SQS/unroutable):
    // release it so Lambda's async retry can try again, then rethrow.
    await ddb.send(new UpdateCommand(dispatchGuardReleaseParams({ tableName: process.env.TABLE_NAME, teamId, leadId }))).catch(() => {});
    throw err;
  }
};

async function dispatchOnce({ teamId, leadId, lead, teamRes, nextStep = null }) {
  // Load all agents for this team — PK scoped (Law 2).
  const agentsRes = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
  }));

  const queueRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
  }));

  // FUB assignment (peopleUpdated → LEAD.assigned_agent_id, see
  // fub_lead_worker/takeover.mjs). Best-effort read; absent → normal routing.
  let pinnedAgentId = null;
  try {
    const leadRow = await ddb.send(new GetCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
      ProjectionExpression: "PK, assigned_agent_id",
    }));
    if (leadRow.Item && leadRow.Item.PK.startsWith(`TEAM#${teamId}`)) pinnedAgentId = leadRow.Item.assigned_agent_id ?? null;
  } catch (e) {
    console.log(JSON.stringify({ level: "WARN", event: "ROUTING_LEAD_READ_FAIL", teamId, error: e.message, ts: Date.now() }));
  }

  // KAN-19 — pure handoff decision (tested in tests/handoff.test.mjs):
  // ROUND_ROBIN / RED_ZONE_BLAST are the unchanged multi-agent paths;
  // SOLO_BROKER (empty roster → broker on METADATA is the implicit sole
  // active agent) and UNROUTABLE (empty roster, no broker contact) are new.
  const decision = selectHandoff({
    agents:   agentsRes.Items ?? [],
    teamMeta: teamRes.Item,
    pointer:  queueRes.Item?.pointer ?? 0,
    pinnedAgentId,
  });

  if (decision.mode === "PINNED") {
    // The agent FUB assigned to this lead is in rotation — hand off to them
    // directly. No round-robin pointer advance (not a pool pick).
    await dispatchClaim({
      teamId, leadId, lead, nextStep,
      team:     teamRes.Item,
      selected: decision.selected,
      logEvent: "ASSIGNED_AGENT_DISPATCHED",
    });
    return { ok: true, dispatched: decision.selected.SK, pinned: true };
  }

  if (decision.mode === "RED_ZONE_BLAST") {
    // Failover: all agents in Red Zone — blast all agents (never drop a lead).
    console.log(JSON.stringify({ level: "WARN", event: "ALL_AGENTS_RED_ZONE", teamId, ts: Date.now() }));

    // Blast every agent regardless of score as emergency fallback
    await blastAllAgents(agentsRes.Items ?? [], teamId, lead, teamRes.Item, leadId);
    return { ok: true, failover: true };
  }

  if (decision.mode === "UNROUTABLE") {
    // KAN-19: previously an empty roster fell into the red-zone blast and
    // "notified" zero agents — the lead silently died. Fail loudly instead:
    // the ai Lambda invokes us async (InvocationType: Event), so a throw
    // triggers Lambda's built-in retries and leaves an ERROR for alarms.
    console.log(JSON.stringify({ level: "ERROR", event: "HANDOFF_UNROUTABLE", teamId, leadId, reason: decision.reason, ts: Date.now() }));
    throw new Error("Handoff unroutable — empty roster and no broker contact on METADATA");
  }

  if (decision.mode === "SOLO_BROKER") {
    // KAN-19: solo tenant — dispatch to the broker exactly like a roster
    // agent (claim JWT + SMS with lead details + 3-min escalation timer).
    // No round-robin pointer to advance for a pool of one implicit agent.
    await dispatchClaim({
      teamId, leadId, lead, nextStep,
      team:     teamRes.Item,
      selected: decision.selected,
      logEvent: "SOLO_BROKER_DISPATCHED",
    });
    return { ok: true, dispatched: decision.selected.SK, solo: true };
  }

  // ROUND_ROBIN — multi-agent path. The pointer advance is a compare-and-set
  // (handoff.mjs pointerCasParams): if another routing moved the pointer
  // between our read and our write, re-read and re-select so two concurrent
  // qualifications never land on the same agent.
  let selected = decision.selected;
  let expected = queueRes.Item?.pointer ?? 0;
  let newPointer = decision.newPointer;
  let advanced = false;
  for (let attempt = 1; attempt <= POINTER_CAS_MAX_ATTEMPTS && !advanced; attempt++) {
    try {
      await ddb.send(new UpdateCommand(pointerCasParams({ tableName: process.env.TABLE_NAME, teamId, expectedPointer: expected, newPointer })));
      advanced = true;
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
      const fresh = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" } }));
      expected = fresh.Item?.pointer ?? 0;
      const re = selectHandoff({ agents: agentsRes.Items ?? [], teamMeta: teamRes.Item, pointer: expected });
      if (re.mode !== "ROUND_ROBIN") throw new Error(`Roster changed mid-dispatch (${re.mode}) — retry via async invoke`);
      selected = re.selected; newPointer = re.newPointer;
      console.log(JSON.stringify({ level: "INFO", event: "ROUND_ROBIN_POINTER_CONTENDED", teamId, attempt, pointer: expected, ts: Date.now() }));
    }
  }
  if (!advanced) throw new Error("Round-robin pointer contended 3x — retry via async invoke");

  await dispatchClaim({
    teamId, leadId, lead, nextStep,
    team:     teamRes.Item,
    selected,
    logEvent: "AGENT_DISPATCHED",
  });

  return { ok: true, dispatched: selected.SK };
}

// Sign the one-time claim JWT, send the claim SMS, log, set the 3-minute
// escalation timer. Shared by the multi-agent round-robin path and the KAN-19
// solo-broker path — both use the SAME claim contract, so escalation and the
// dashboard claim endpoint verify the token identically.
async function dispatchClaim({ teamId, leadId, lead, team, selected, logEvent, nextStep = null }) {
  const secrets = await getSecrets();

  // Sign one-time claim JWT (3-min expiry). leadId is the canonical id.
  const agentId    = selected.SK.replace("AGENT#", "");
  const claimToken = signClaimToken(
    { lead_id: leadId, team_id: teamId, agent_id: agentId, exp: Math.floor(Date.now() / 1000) + 180 },
    secrets.jwt.private_key,
  );

  // FIX 1 — send claim-link SMS to selected agent
  const agentPhone = selected.phone_number;
  if (!agentPhone) {
    // FIX 3 — guard missing phone_number gracefully instead of throwing
    console.log(JSON.stringify({ level: "WARN", event: "AGENT_NO_PHONE", teamId, agentSK: selected.SK, ts: Date.now() }));
  } else {
    // AC 3 (KAN-19): notification carries lead details + takeover/claim path.
    const smsBody = buildClaimSms(lead, claimUrlFor(claimToken), { nextStep });

    const sendSms = smsSenderFor(secrets);
    await sendSms({
      team, teamId,
      body: smsBody,
      from: team.twilio_number,   // FIX 2 — use team's Twilio number
      to:   agentPhone,
      purpose: "agent",
    });
  }

  console.log(JSON.stringify({ level: "INFO", event: logEvent, teamId, agentSK: selected.SK, leadId, ts: Date.now() }));

  // Set 3-minute escalation timer (DelaySeconds=180).
  await sqs.send(new SendMessageCommand({
    QueueUrl:     process.env.ESCALATION_QUEUE_URL,
    MessageBody:  JSON.stringify({ teamId, leadId, agentId, lead, claimToken }),
    DelaySeconds: 180,
  }));
}

// Twilio client behind the provider boundary: a simulated tenant's texts are
// captured to TEAM#<id>#SIMSMS (dev simulator) instead of sent. Same code in
// dev and prod; only METADATA.simulated differs.
function smsSenderFor(secrets) {
  const client = twilio(
    secrets.twilio.apiKeySid,
    secrets.twilio.apiKeySecret,
    { accountSid: secrets.twilio.accountSid },
  );
  return makeSmsSender({
    sendReal: (m) => client.messages.create(withStatusCallback(m, process.env.API_BASE_URL)),
    putSim:   (Item) => ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item })),
    log: (o) => console.log(JSON.stringify(o)),
  });
}

// Emergency blast to ALL agents when entire pool is in Red Zone
async function blastAllAgents(agents, teamId, lead, team, leadId) {
  const secrets = await getSecrets();
  const sendSms = smsSenderFor(secrets);

  const agentId    = "FAILOVER";
  const stealToken = signClaimToken(
    { lead_id: leadId, team_id: teamId, agent_id: agentId, exp: Math.floor(Date.now() / 1000) + 180 },
    secrets.jwt.private_key,
  );
  const stealUrl = claimUrlFor(stealToken, { steal: true });

  // Concurrent send (Promise.all) — fire all SMS simultaneously instead of
  // awaiting each in series. Per-promise .catch isolates failures so one
  // bad number does not reject the whole batch.
  // NOTE: safe up to ~10 agents on a long-code number. Above that, route
  //       through a Twilio Messaging Service to avoid the 1 msg/sec limit.
  const sends = agents
    .filter(a => a.phone_number && a.status === "ACTIVE")
    .map(a => sendSms({
      team, teamId,
      body: `🚨 Unclaimed lead — first to respond wins! ${lead.name ?? ""} interested in ${lead.property_address ?? "a property"}. Claim: ${stealUrl}`,
      from: team.twilio_number,
      to:   a.phone_number,
      purpose: "agent",
    }).catch(err => console.log(JSON.stringify({ level: "WARN", event: "BLAST_SMS_FAIL", agentSK: a.SK, error: err.message }))));

  await Promise.all(sends);
}

// ── D-5: weekly LPP score decay ──────────────────────────────────────────────
// Drift every agent's lpp_score toward the 5.0 baseline by 5% of the gap, once a
// week (Master Doc §8). LAW-2 EXCEPTION (documented): this is an account-wide
// admin sweep, not a tenant-scoped request, so it Scans across all teams rather
// than querying a single PK. The routing role is granted dynamodb:Scan for this.
async function runWeeklyDecay() {
  let scanned = 0, updated = 0, ExclusiveStartKey;
  do {
    const page = await ddb.send(new ScanCommand({
      TableName:                 process.env.TABLE_NAME,
      FilterExpression:          "begins_with(SK, :a)",
      ExpressionAttributeValues: { ":a": "AGENT#" },
      ProjectionExpression:      "PK, SK, lpp_score",
      ExclusiveStartKey,
    }));
    for (const a of page.Items ?? []) {
      scanned++;
      const score = typeof a.lpp_score === "number" ? a.lpp_score : 5.0;
      const next  = decayScore(score);
      if (next === score) continue;
      await ddb.send(new UpdateCommand({
        TableName:                 process.env.TABLE_NAME,
        Key:                       { PK: a.PK, SK: a.SK },
        UpdateExpression:          "SET lpp_score = :v, last_decay_at = :t",
        ExpressionAttributeValues: { ":v": next, ":t": Date.now() },
      }));
      updated++;
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  console.log(JSON.stringify({ level: "INFO", event: "LPP_DECAY_SWEEP", scanned, updated, ts: Date.now() }));
  return { ok: true, decay: true, scanned, updated };
}
