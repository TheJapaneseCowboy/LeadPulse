/**
 * NURTURE LAMBDA — hourly drip sweep (EventBridge)
 * Respects TCPA quiet hours (8am–8pm local time per lead area code).
 * Queries nurture_queue by GSI (due-index), advances sequence steps.
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: isQuietHours returned true for every possible hour value.
 *         The condition was `hour < 13 || hour >= 2` which is true for
 *         ALL integers (any hour is either < 13 or >= 2). This permanently
 *         blocked every nurture message from ever being sent.
 *         Fixed: proper 8am–8pm window in the lead's local timezone.
 *         Production path: use area code → timezone mapping.
 *         Current path: best-effort UTC offset lookup by area code prefix.
 *
 * FIX 2: IndexName was "twilio-number-index" — the wrong GSI.
 *         The nurture queue needs a GSI keyed on a due-date bucket to
 *         efficiently find messages ready to send. Changed to "due-index".
 *         IMPORTANT: this GSI must be defined in your Terraform DynamoDB
 *         resource. The GSI structure is:
 *           Partition key: due_bucket (String) — always "DUE"
 *           Sort key:      due_at (String ISO timestamp)
 *
 * FIX 3: The query KeyConditionExpression referred to "SK" as the sort key
 *         but the due-index GSI sort key is "due_at". Fixed the expression.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }  from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";
import { makeSmsSender } from "./sms_provider.mjs";   // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { withStatusCallback } from "./delivery.mjs";   // every real send carries the Twilio statusCallback (pure, tested)

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const t = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }));
  _sec = { twilio: JSON.parse(t.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

// FIX 1 — proper quiet hours: no contact before 8am or at/after 8pm local time
// (same 8pm cutoff as ai/comms.mjs QUIET_START_HOUR: FL, OK and MD forbid later texts).
// Area code → approximate UTC offset map (US coverage; expand as needed).
// Production: use a proper tz database (e.g., libphonenumber + tzdata).
const AREA_CODE_OFFSETS = {
  "2": -5,  // Eastern (202, 212, 213...)
  "3": -5,
  "4": -6,  // Central / Mountain (404, 480...)
  "5": -6,
  "6": -5,
  "7": -7,  // Mountain / Pacific (702, 720...)
  "8": -8,  // Pacific (818, 858...)
  "9": -8,
};

function getLocalHour(phone) {
  // Strip non-digits, take area code first digit (rough US timezone signal)
  const digits = (phone ?? "").replace(/\D/g, "");
  // E.164: +1NXXNXXXXXX → area code starts at index 1
  const areaFirst = digits.length >= 4 ? digits[digits.startsWith("1") ? 1 : 0] : null;
  const offset    = AREA_CODE_OFFSETS[areaFirst] ?? -5;  // default Eastern
  const utcHour   = new Date().getUTCHours();
  return ((utcHour + offset) + 24) % 24;
}

// FIX 1 — was: `hour < 13 || hour >= 2` (true for every possible hour)
// Now:    true when local hour is before 8am or at/after 8pm (TCPA-safe window)
function isQuietHours(phone) {
  const localHour = getLocalHour(phone);
  return localHour < 8 || localHour >= 20;
}

export const handler = async () => {
  const now     = new Date().toISOString();
  const secrets = await getSecrets();
  const client  = twilio(
    secrets.twilio.apiKeySid,
    secrets.twilio.apiKeySecret,
    { accountSid: secrets.twilio.accountSid },
  );
  const sendSms = makeSmsSender({
    sendReal: (m) => client.messages.create(withStatusCallback(m, process.env.API_BASE_URL)),
    putSim:   (Item) => ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item })),
    log: (o) => console.log(JSON.stringify(o)),
  });
  // T2 (takeover pause): a drip must not land while an agent is texting the
  // lead from Follow Up Boss (fub_lead_worker writes TEAM#<id>#PAUSE / <phone>;
  // the ai Lambda honours it, this sweep did not). The role has Query but no
  // GetItem on the table, so the pause row is read with a key-equality Query.
  async function isPaused(teamId, phone) {
    if (!teamId || !phone) return false;
    const r = await ddb.send(new QueryCommand({
      TableName:                 process.env.TABLE_NAME,
      KeyConditionExpression:    "PK = :pk AND SK = :sk",
      ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#PAUSE`, ":sk": phone },
      Limit: 1,
    }));
    return (r.Items?.length ?? 0) > 0;
  }
  // Drip items carry only the from-number; resolve the owning tenant once per
  // number so a simulated tenant's drips are captured, never sent.
  const teamByNumber = new Map();
  async function teamFor(twilioNumber) {
    if (!teamByNumber.has(twilioNumber)) {
      const r = await ddb.send(new QueryCommand({
        TableName:                 process.env.TABLE_NAME,
        IndexName:                 "twilio-number-index",
        KeyConditionExpression:    "twilio_number = :n",
        FilterExpression:          "SK = :meta",
        ExpressionAttributeValues: { ":n": twilioNumber, ":meta": "METADATA" },
      })).catch(() => ({ Items: [] }));
      teamByNumber.set(twilioNumber, r.Items?.[0] ?? null);
    }
    return teamByNumber.get(twilioNumber);
  }

  // FIX 2+3 — correct GSI name and sort key attribute name
  // The "due-index" GSI must exist in Terraform with:
  //   hash_key  = "due_bucket"   (always "DUE" for pending items)
  //   range_key = "due_at"       (ISO timestamp of when to send)
  const due = await ddb.send(new QueryCommand({
    TableName:                 process.env.TABLE_NAME,
    IndexName:                 "due-index",                 // FIX 2 — was "twilio-number-index"
    KeyConditionExpression:    "due_bucket = :b AND due_at <= :now",  // FIX 3 — was "SK <= :now"
    ExpressionAttributeValues: { ":b": "DUE", ":now": now },
    Limit: 100,
  }));

  let sent = 0, skipped = 0, failed = 0;

  for (const item of due.Items ?? []) {
    // FIX 1 — quiet hours now actually works
    if (isQuietHours(item.phone)) { skipped++; continue; }

    // TCPA: honour opt-out flag
    if (item.opted_in === false)  { skipped++; continue; }

    try {
      if (item.channel === "sms" && item.twilio_number && item.phone) {
        const team = await teamFor(item.twilio_number);
        const teamIdForItem = team?.team_id ?? item.team_id;
        if (await isPaused(teamIdForItem, item.phone)) {
          // Left DUE: the next sweep re-checks; the broker lifts the pause from the dashboard.
          console.log(JSON.stringify({ level: "INFO", event: "NURTURE_SKIP_PAUSED", teamId: teamIdForItem, pk: item.PK, ts: Date.now() }));
          skipped++;
          continue;
        }
        await sendSms({
          team, teamId: team?.team_id ?? item.team_id,
          body: item.message_template,
          from: item.twilio_number,
          to:   item.phone,
          purpose: "lead",
        });
        sent++;
      } else if (item.channel === "email") {
        // TODO: SES email send
      }

      // Advance sequence step and mark SENT
      await ddb.send(new UpdateCommand({
        TableName:                 process.env.TABLE_NAME,
        Key:                       { PK: item.PK, SK: item.SK },
        UpdateExpression:          "SET #status = :s, sequence_step = sequence_step + :one, sent_at = :t",
        ExpressionAttributeNames:  { "#status": "status" },
        ExpressionAttributeValues: { ":s": "SENT", ":one": 1, ":t": now },
      }));

    } catch (err) {
      failed++;
      console.log(JSON.stringify({ level: "ERROR", event: "NURTURE_SEND_FAIL", pk: item.PK, error: err.message, ts: Date.now() }));
      // Mark FAILED so the drip sequence doesn't get stuck
      await ddb.send(new UpdateCommand({
        TableName:                 process.env.TABLE_NAME,
        Key:                       { PK: item.PK, SK: item.SK },
        UpdateExpression:          "SET #status = :s",
        ExpressionAttributeNames:  { "#status": "status" },
        ExpressionAttributeValues: { ":s": "FAILED" },
      })).catch(() => {}); // best-effort
    }
  }

  console.log(JSON.stringify({ level: "INFO", event: "NURTURE_SWEEP", sent, skipped, failed, swept_at: now }));
  return { ok: true, sent, skipped, failed, swept_at: now };
};
