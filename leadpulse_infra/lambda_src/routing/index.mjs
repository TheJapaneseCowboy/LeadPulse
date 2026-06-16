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
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, GetCommand, TransactWriteCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";                               // FIX 1 — import Twilio
import crypto from "crypto";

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

function signClaimToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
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

  const { teamId, lead, lead_id } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // D-3: use the canonical lead_id threaded from ingest → ai; never re-mint.
  // Deterministic phone-derived fallback keeps it consistent if the field is absent.
  const leadId = lead_id ?? `LEAD#${lead.phone}`;

  // FIX 2 — fetch team METADATA to get twilio_number for the From field
  const teamRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!teamRes.Item) throw new Error("Team not found — failing closed");
  // Law 8: post-read ownership check
  if (!teamRes.Item.PK.startsWith(`TEAM#${teamId}`))
    throw new Error("TenantViolation");

  // Load all agents for this team — PK scoped (Law 2).
  const agentsRes = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
  }));

  const eligible = (agentsRes.Items ?? []).filter(a =>
    a.status === "ACTIVE" && (a.lpp_score ?? 5.0) >= 4.0
  );

  const queueRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
  }));
  const pointer = (queueRes.Item?.pointer ?? 0) % Math.max(eligible.length, 1);

  if (eligible.length === 0) {
    // Failover: all agents in Red Zone — blast all agents (never drop a lead).
    console.log(JSON.stringify({ level: "WARN", event: "ALL_AGENTS_RED_ZONE", teamId, ts: Date.now() }));

    // Blast every agent regardless of score as emergency fallback
    await blastAllAgents(agentsRes.Items ?? [], teamId, lead, teamRes.Item, leadId);
    return { ok: true, failover: true };
  }

  const selected    = eligible[pointer];
  const newPointer  = (pointer + 1) % eligible.length;

  // Atomic pointer update.
  await ddb.send(new TransactWriteCommand({
    TransactItems: [{
      Update: {
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
        UpdateExpression: "SET pointer = :p, last_updated = :t",
        ExpressionAttributeValues: { ":p": newPointer, ":t": Date.now() },
      },
    }],
  }));

  const secrets = await getSecrets();

  // Sign one-time claim JWT (3-min expiry). leadId is the canonical id from above.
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
    const claimUrl  = `https://app.appointmentturn.com/claim?token=${encodeURIComponent(claimToken)}`;
    const leadName  = lead.name ?? "New lead";
    const property  = lead.property_address ?? "a property";

    const smsBody = [
      `🔔 Hot lead: ${leadName} is interested in ${property}.`,
      `Tap to claim (3 min window): ${claimUrl}`,
    ].join(" ");

    const client = twilio(
      secrets.twilio.apiKeySid,
      secrets.twilio.apiKeySecret,
      { accountSid: secrets.twilio.accountSid },
    );
    await client.messages.create({
      body: smsBody,
      from: teamRes.Item.twilio_number,   // FIX 2 — use team's Twilio number
      to:   agentPhone,
    });
  }

  console.log(JSON.stringify({ level: "INFO", event: "AGENT_DISPATCHED", teamId, agentSK: selected.SK, leadId, ts: Date.now() }));

  // Set 3-minute escalation timer (DelaySeconds=180).
  await sqs.send(new SendMessageCommand({
    QueueUrl:     process.env.ESCALATION_QUEUE_URL,
    MessageBody:  JSON.stringify({ teamId, leadId, agentId, lead, claimToken }),
    DelaySeconds: 180,
  }));

  return { ok: true, dispatched: selected.SK };
};

// Emergency blast to ALL agents when entire pool is in Red Zone
async function blastAllAgents(agents, teamId, lead, team, leadId) {
  const secrets = await getSecrets();
  const client  = twilio(
    secrets.twilio.apiKeySid,
    secrets.twilio.apiKeySecret,
    { accountSid: secrets.twilio.accountSid },
  );

  const agentId    = "FAILOVER";
  const stealToken = signClaimToken(
    { lead_id: leadId, team_id: teamId, agent_id: agentId, exp: Math.floor(Date.now() / 1000) + 180 },
    secrets.jwt.private_key,
  );
  const stealUrl = `https://app.appointmentturn.com/claim?token=${encodeURIComponent(stealToken)}&steal=1`;

  // Concurrent send (Promise.all) — fire all SMS simultaneously instead of
  // awaiting each in series. Per-promise .catch isolates failures so one
  // bad number does not reject the whole batch.
  // NOTE: safe up to ~10 agents on a long-code number. Above that, route
  //       through a Twilio Messaging Service to avoid the 1 msg/sec limit.
  const sends = agents
    .filter(a => a.phone_number && a.status === "ACTIVE")
    .map(a => client.messages.create({
      body: `🚨 Unclaimed lead — first to respond wins! ${lead.name ?? ""} interested in ${lead.property_address ?? "a property"}. Claim: ${stealUrl}`,
      from: team.twilio_number,
      to:   a.phone_number,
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
      const next  = Math.round((score + (5.0 - score) * 0.05) * 100) / 100; // 5% toward 5.0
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
