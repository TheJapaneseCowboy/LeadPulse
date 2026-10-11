/**
 * ESCALATION LAMBDA — LPP timeout + failover (Master Doc §8, §13 Failure Path)
 * Triggered by SQS escalation queue after 3-minute delay.
 * Checks claim status: timeout → -1 LPP + failover blast; ghost snatch → -3 LPP.
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: Failover blast was a TODO comment. When the primary agent timed out,
 *         the -1 LPP penalty was correctly applied, but no SMS was ever sent
 *         to other agents. The lead sat unclaimed indefinitely.
 *         Implemented: query all eligible agents (score >= 4.0, ACTIVE),
 *         exclude the original agent, send steal-link SMS to all of them.
 *
 * FIX 2: Failover requires fetching the team METADATA for the twilio_number
 *         (From field in SMS) and the agent roster. Added those queries.
 *
 * FIX 3: The steal-link token needs to be signed. Reused the same signing
 *         function from routing Lambda so the dashboard claim endpoint
 *         can verify it identically.
 *
 * KAN-19: Solo-tenant timeout path. When routing dispatched to the implicit
 *         solo broker (agent_id = SOLO_BROKER, no roster rows), there is no
 *         AGENT# item to penalise (an LPP ADD would upsert a phantom row and
 *         poison future routing — see ./solo.mjs) and nobody else to blast.
 *         On timeout we re-notify the broker once with a fresh claim link.
 *         Multi-agent behavior is unchanged.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";  // FIX 2 — QueryCommand added
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";    // FIX 1 — import Twilio
import { makeSmsSender, isSimulatedTeam } from "./sms_provider.mjs";   // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { withStatusCallback } from "./delivery.mjs";   // every real send carries the Twilio statusCallback (pure, tested)
import crypto from "crypto";
import { SOLO_BROKER_AGENT_ID, isSoloBrokerAgent, timeoutDecision, buildSoloRenotifySms, claimUrlFor } from "./solo.mjs"; // KAN-19 + env-aware claim link (pure, tested)
import { claimOutcome } from "./claim_outcome.mjs"; // CLAIMED scoring: real tenants have no call-logging source (pure, tested)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Twilio client behind the provider boundary: a simulated tenant's texts are
// captured to TEAM#<id>#SIMSMS (dev simulator) instead of sent.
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

// FIX 3 — same signing scheme as routing Lambda (dashboard claim verifies both)
function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyToken(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const sig = crypto.createHmac("sha256", secret)
    .update(`${parts[0]}.${parts[1]}`).digest("base64url");
  if (sig !== parts[2]) return null;
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  if (payload.exp < Date.now() / 1000) return null;
  return payload;
}

async function writeLPPEvent(teamId, agentId, delta, reason, leadId) {
  const now = Date.now();
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK: `TEAM#${teamId}#LPP`, SK: `${agentId}#${now}`,
      event_type: reason, delta, lead_id: leadId, ts: now,
      expires_at: Math.floor(now / 1000) + 63_072_000,
    },
  }));
  await ddb.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
    UpdateExpression: "ADD lpp_score :d SET last_lpp_event = :t",
    ExpressionAttributeValues: { ":d": delta, ":t": now },
  }));
}

// FIX 1 — blast steal-link SMS to all eligible agents except the timed-out one
async function fireFailoverBlast(teamId, leadId, lead, originalAgentId) {
  const secrets = await getSecrets();

  // FIX 2 — fetch team for twilio_number
  const teamRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!teamRes.Item?.twilio_number) {
    console.log(JSON.stringify({ level: "WARN", event: "FAILOVER_NO_TWILIO_NUMBER", teamId, ts: Date.now() }));
    return;
  }

  // FIX 2 — fetch agent roster
  const agentsRes = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
  }));

  // Eligible pool for failover: ACTIVE, score >= 4.0, not the original agent
  const eligible = (agentsRes.Items ?? []).filter(a =>
    a.status === "ACTIVE" &&
    (a.lpp_score ?? 5.0) >= 4.0 &&
    a.SK.replace("AGENT#", "") !== originalAgentId
  );

  if (!eligible.length) {
    console.log(JSON.stringify({ level: "WARN", event: "FAILOVER_NO_ELIGIBLE_AGENTS", teamId, ts: Date.now() }));
    return;
  }

  const sendSms = smsSenderFor(secrets);
  const now    = Date.now();

  // Concurrent send (Promise.all) — see routing/index.mjs blastAllAgents note.
  // Per-promise .catch isolates individual failures.
  const sends = eligible
    .filter(a => a.phone_number)
    .map(agent => {
      const agentId = agent.SK.replace("AGENT#", "");
      const stealToken = signToken(
        { lead_id: leadId, team_id: teamId, agent_id: agentId, steal: true, exp: Math.floor(now / 1000) + 180 },
        secrets.jwt.private_key,
      );
      const stealUrl = claimUrlFor(stealToken, { steal: true });
      const smsBody = [
        `⚡ Unclaimed lead! ${lead?.name ?? "A lead"} is interested in`,
        `${lead?.property_address ?? "a property"}. First to respond wins.`,
        `Claim now: ${stealUrl}`,
      ].join(" ");
      return sendSms({
        team: teamRes.Item, teamId,
        body: smsBody,
        from: teamRes.Item.twilio_number,
        to:   agent.phone_number,
        purpose: "agent",
      }).catch(err =>
        console.log(JSON.stringify({ level: "WARN", event: "FAILOVER_SMS_FAIL", agentSK: agent.SK, error: err.message }))
      );
    });

  await Promise.all(sends);

  console.log(JSON.stringify({ level: "INFO", event: "FAILOVER_BLAST_SENT", teamId, leadId, count: eligible.length, ts: now }));
}

// KAN-19 — solo-tenant timeout: one reminder SMS to the broker with a fresh
// claim token. No LPP write (no roster row exists; an ADD would create a
// phantom AGENT#SOLO_BROKER item) and no blast (there are no other agents).
// A Twilio failure here throws → the SQS record lands in batchItemFailures →
// the queue redrives it, so the re-notify is retried, not dropped.
async function renotifySoloBroker(teamId, leadId, lead) {
  const teamRes = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  // Law 8: post-read ownership check.
  if (teamRes.Item && !teamRes.Item.PK.startsWith(`TEAM#${teamId}`))
    throw new Error("TenantViolation");

  const decision = timeoutDecision({ agentId: SOLO_BROKER_AGENT_ID, teamMeta: teamRes.Item });
  if (decision.action !== "RENOTIFY_BROKER") {
    console.log(JSON.stringify({ level: "WARN", event: "SOLO_BROKER_RENOTIFY_SKIPPED", teamId, leadId, reason: decision.reason, ts: Date.now() }));
    return;
  }
  if (!teamRes.Item?.twilio_number) {
    console.log(JSON.stringify({ level: "WARN", event: "SOLO_BROKER_RENOTIFY_SKIPPED", teamId, leadId, reason: "NO_TWILIO_NUMBER", ts: Date.now() }));
    return;
  }

  const secrets = await getSecrets();
  const now     = Date.now();
  const claimToken = signToken(
    { lead_id: leadId, team_id: teamId, agent_id: SOLO_BROKER_AGENT_ID, exp: Math.floor(now / 1000) + 180 },
    secrets.jwt.private_key,
  );
  const claimUrl = claimUrlFor(claimToken);

  const sendSms = smsSenderFor(secrets);
  await sendSms({
    team: teamRes.Item, teamId,
    body: buildSoloRenotifySms(lead, claimUrl),
    from: teamRes.Item.twilio_number,
    to:   decision.broker.phone_number,
    purpose: "broker",
  });

  console.log(JSON.stringify({ level: "INFO", event: "SOLO_BROKER_RENOTIFIED", teamId, leadId, ts: now }));
}

export const handler = async (event) => {
  const failures = [];

  for (const record of event.Records ?? []) {
    try {
      const msg     = JSON.parse(record.body);
      const { teamId, leadId, agentId, lead, claimToken } = msg;
      if (!teamId) throw new Error("No teamId");

      const secrets = await getSecrets();
      const payload = verifyToken(claimToken, secrets.jwt.private_key);

      // Check lead claim status — PK server-side (Laws 1+2).
      const leadRec = await ddb.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
      }));

      // Law 8: post-read ownership check.
      if (leadRec.Item && !leadRec.Item.PK.startsWith(`TEAM#${teamId}`))
        throw new Error("TenantViolation");

      const status = leadRec.Item?.routing_status ?? "PENDING";

      if (status === "PENDING") {
        // Timeout — penalise and failover.
        console.log(JSON.stringify({ level: "INFO", event: "LEAD_TIMEOUT", teamId, leadId, agentId, ts: Date.now() }));

        if (isSoloBrokerAgent(agentId)) {
          // KAN-19: solo tenant — no roster row to penalise, nobody to blast.
          await renotifySoloBroker(teamId, leadId, lead);
        } else {
          await writeLPPEvent(teamId, agentId, -1, "TIMEOUT", leadId);

          // FIX 1 — fire the failover blast (was a TODO)
          await fireFailoverBlast(teamId, leadId, lead, agentId);
        }

      } else if (status === "CLAIMED") {
        if (isSoloBrokerAgent(agentId)) {
          // KAN-19: no LPP bookkeeping for the implicit broker agent — an LPP
          // ADD would upsert a phantom AGENT#SOLO_BROKER roster row.
          console.log(JSON.stringify({ level: "INFO", event: "SOLO_BROKER_CLAIM_RESOLVED", teamId, leadId, ts: Date.now() }));
        } else {
          // `call_logged_at` is written only by the dev simulator; a real
          // tenant has no call-logging source, so a missing log must not
          // score −3 (it dropped every real agent below the 4.0 routing floor
          // after one claim). Decision is pure — see ./claim_outcome.mjs.
          const teamRes = await ddb.send(new GetCommand({
            TableName: process.env.TABLE_NAME,
            Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
          }));
          // Law 8: post-read ownership check.
          if (teamRes.Item && !teamRes.Item.PK.startsWith(`TEAM#${teamId}`))
            throw new Error("TenantViolation");

          const outcome = claimOutcome({
            claimedAt:    leadRec.Item?.claimed_at,
            callLoggedAt: leadRec.Item?.call_logged_at,
            simulated:    isSimulatedTeam(teamRes.Item),
          });
          console.log(JSON.stringify({ level: outcome.level, event: outcome.event, teamId, leadId, agentId, ts: Date.now() }));
          if (outcome.delta !== 0) await writeLPPEvent(teamId, agentId, outcome.delta, outcome.event, leadId);
        }
      }

    } catch (err) {
      console.log(JSON.stringify({ level: "ERROR", event: "ESCALATION_FAIL", error: err.message, ts: Date.now() }));
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
};
