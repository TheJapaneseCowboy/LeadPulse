/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  OUTBOX FLUSH  —  lambda_src/outbox_flush/index.mjs            (KAN-15)
 * ─────────────────────────────────────────────────────────────────────────────
 *  EventBridge-scheduled sweep (every ~10 min). Delivers AI messages that were
 *  deferred because they fell in the lead's quiet hours (8pm–8am local). The AI
 *  lambda stores those as:
 *      PK = "SYS#OUTBOX"
 *      SK = `${dueISO}#${teamId}#${phone}#${createdMs}`   (dueISO ≈ 08:05 local)
 *  This sweep sends every item whose dueISO has passed, re-checking opt-out at
 *  send time. No GSI needed — it's a single base-table partition query.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";
import { makeSmsSender } from "./sms_provider.mjs";   // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { withStatusCallback, deliveryLookupItem } from "./delivery.mjs";   // Twilio statusCallback + SID#<sid> lookup for delivery status (pure, tested)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = null, _exp = 0;
async function getTwilio() {
  if (_sec && Date.now() < _exp) return _sec;
  const t = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }));
  _sec = JSON.parse(t.SecretString);
  _exp = Date.now() + 300_000;
  return _sec;
}

export const handler = async () => {
  const nowISO = new Date().toISOString();

  // All outbox items whose dueISO <= now (the ￿ sentinel includes the suffix).
  const due = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND SK <= :sk",
    ExpressionAttributeValues: { ":pk": "SYS#OUTBOX", ":sk": `${nowISO}#￿` },
    Limit: 100,
  }));
  const items = due.Items ?? [];
  if (!items.length) {
    console.log(JSON.stringify({ level: "INFO", event: "OUTBOX_FLUSH_EMPTY", ts: Date.now() }));
    return { sent: 0, skipped: 0, failed: 0 };
  }

  const tw     = await getTwilio();
  const client = twilio(tw.apiKeySid, tw.apiKeySecret, { accountSid: tw.accountSid });
  const sendSms = makeSmsSender({
    sendReal: (m) => client.messages.create(withStatusCallback(m, process.env.API_BASE_URL)),
    putSim:   (Item) => ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item })),
    log: (o) => console.log(JSON.stringify(o)),
  });
  // One METADATA read per tenant per sweep: a simulated tenant's deferred
  // texts are captured (TEAM#<id>#SIMSMS), never sent.
  const teamCache = new Map();
  async function teamFor(teamId) {
    if (!teamCache.has(teamId)) {
      const r = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } })).catch(() => ({}));
      teamCache.set(teamId, r.Item ?? null);
    }
    return teamCache.get(teamId);
  }

  let sent = 0, skipped = 0, failed = 0;
  for (const it of items) {
    try {
      // Opt-out may have arrived between defer and flush — re-check, never send.
      const optOut = await ddb.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${it.team_id}#OPTOUT`, SK: it.phone },
      }));
      if (optOut.Item) {
        await ddb.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { PK: it.PK, SK: it.SK } }));
        skipped++;
        console.log(JSON.stringify({ level: "INFO", event: "OUTBOX_SKIP_OPTOUT", teamId: it.team_id, ts: Date.now() }));
        continue;
      }
      // Human takeover may have started between defer and flush — the agent
      // owns the thread now; a stale AI text would talk over them.
      const paused = await ddb.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${it.team_id}#PAUSE`, SK: it.phone },
      }));
      if (paused.Item) {
        await ddb.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { PK: it.PK, SK: it.SK } }));
        skipped++;
        console.log(JSON.stringify({ level: "INFO", event: "OUTBOX_SKIP_PAUSED", teamId: it.team_id, ts: Date.now() }));
        continue;
      }

      const sent = await sendSms({ team: await teamFor(it.team_id), teamId: it.team_id, body: it.body, from: it.twilio_number, to: it.phone, purpose: "lead" });
      // SID#<sid> lookup for the delivery-status webhook (7-day TTL). The CONV row
      // was written at defer time under a different timestamp, so the status is
      // recorded on the lookup item itself. Best-effort, never blocks the flush.
      const lookup = deliveryLookupItem({ sid: sent?.sid, simulated: sent?.simulated, teamId: it.team_id, phone: it.phone, nowMs: Date.now() });
      if (lookup) await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: lookup }))
        .catch((e) => console.log(JSON.stringify({ level: "WARN", event: "DELIVERY_LOOKUP_WRITE_FAIL", teamId: it.team_id, error: e.message, ts: Date.now() })));
      await ddb.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { PK: it.PK, SK: it.SK } }));
      sent++;
      console.log(JSON.stringify({ level: "INFO", event: "AI_SMS_FLUSHED", teamId: it.team_id, ts: Date.now() }));
    } catch (err) {
      failed++;
      // Leave the item in place — the next sweep retries (7-day TTL bounds it).
      console.log(JSON.stringify({ level: "ERROR", event: "OUTBOX_FLUSH_FAIL", teamId: it.team_id, error: err.message, ts: Date.now() }));
    }
  }

  console.log(JSON.stringify({ level: "INFO", event: "OUTBOX_FLUSH", sent, skipped, failed, ts: Date.now() }));
  return { sent, skipped, failed };
};
