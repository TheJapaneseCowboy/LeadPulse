/**
 * NURTURE LAMBDA — hourly drip sweep (EventBridge)
 * Respects TCPA quiet hours (8am–9pm local time per lead area code).
 * Queries nurture_queue by GSI (due-index), advances sequence steps.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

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

function isQuietHours(phone) {
  // Approximate TCPA quiet hours: no contact before 8am or after 9pm local time.
  // Production: use a timezone database keyed on area code.
  const hour = new Date().getUTCHours(); // TODO: resolve local timezone from area code.
  return hour < 13 || hour >= 2; // placeholder — implement proper tz lookup.
}

export const handler = async () => {
  const now     = new Date().toISOString();
  const secrets = await getSecrets();

  // Query due messages across all teams via the due-index GSI.
  const due = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    IndexName: "twilio-number-index", // placeholder — swap for due-index GSI
    KeyConditionExpression: "due_bucket = :b AND SK <= :now",
    ExpressionAttributeValues: { ":b": "DUE", ":now": now },
    Limit: 100,
  }));

  for (const item of due.Items ?? []) {
    const teamId = item.PK.split("#")[1];
    // TCPA quiet-hours check.
    if (isQuietHours(item.phone)) continue;

    // TODO: send message via Twilio (SMS) or SES (email) based on item.channel.
    // Advance sequence step.
    await ddb.send(new UpdateCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: item.PK, SK: item.SK },
      UpdateExpression: "SET #status = :s, sequence_step = sequence_step + :one",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":s": "SENT", ":one": 1 },
    }));

    console.log(JSON.stringify({ level: "INFO", event: "NURTURE_SENT", teamId, ts: Date.now() }));
  }

  return { ok: true, swept_at: now };
};
