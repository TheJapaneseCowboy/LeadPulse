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
import { DynamoDBDocumentClient, QueryCommand, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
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
  const { teamId, lead } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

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
    await blastAllAgents(agentsRes.Items ?? [], teamId, lead, teamRes.Item);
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
  const leadId  = `LEAD#${Date.now()}#${lead.phone}`;

  // Sign one-time claim JWT (3-min expiry).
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
async function blastAllAgents(agents, teamId, lead, team) {
  const secrets = await getSecrets();
  const client  = twilio(
    secrets.twilio.apiKeySid,
    secrets.twilio.apiKeySecret,
    { accountSid: secrets.twilio.accountSid },
  );

  const agentId    = "FAILOVER";
  const leadId     = `LEAD#${Date.now()}#${lead.phone}`;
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
