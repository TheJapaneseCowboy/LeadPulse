/**
 * BILLING CLEANUP LAMBDA — guaranteed Stripe subscription cancellation.
 *
 * Consumes durable cancellation intents from the billing-cleanup queue. The
 * dashboard's account-delete flow enqueues the intent BEFORE purging any data
 * and still attempts an immediate cancel; this consumer is the guarantee —
 * it retries via SQS redelivery until Stripe confirms the subscription is not
 * billing (idempotent: "already canceled"/"missing" count as success).
 * After max receives, the message lands in the alarmed DLQ for a human.
 *
 * Classification logic is pure + tested (stripe_cancel.mjs / tests/billing_cleanup.test.mjs).
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { classifyCancelResponse, parseIntent } from "./stripe_cancel.mjs";
import { isReleaseEligible, releaseUrl, classifyReleaseResponse } from "./number_release.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const sm = new SecretsManagerClient({});
let _key = null, _exp = 0;
async function getStripeKey() {
  if (_key && Date.now() < _exp) return _key;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }));
  _key = JSON.parse(r.SecretString).secret_key;
  _exp = Date.now() + 300_000;
  return _key;
}
let _tw = null, _twExp = 0;
async function getTwilio() {
  if (_tw && Date.now() < _twExp) return _tw;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }));
  const t = JSON.parse(r.SecretString);
  _tw = { accountSid: t.accountSid, auth: "Basic " + Buffer.from(`${t.apiKeySid}:${t.apiKeySecret}`).toString("base64") };
  _twExp = Date.now() + 300_000;
  return _tw;
}

// Account-delete intent: release the tenant's Twilio number. Idempotent —
// 204 (released) and 404 (already gone) are both done; anything else retries
// via SQS redelivery up to the DLQ (same guarantee as the Stripe cancel).
async function releaseNumberIntent(intent) {
  const tw = await getTwilio();
  const resp = await fetch(releaseUrl(tw.accountSid, intent.number_sid), { method: "DELETE", headers: { Authorization: tw.auth } });
  const verdict = classifyReleaseResponse(resp.status) === "done" ? "done" : "retry";
  console.log(JSON.stringify({
    level: verdict === "done" ? "INFO" : "WARN",
    event: verdict === "done" ? "NUMBER_RELEASED_ON_DELETE" : "NUMBER_RELEASE_RETRY",
    teamId: intent.team_id, numberSid: intent.number_sid, status: resp.status, ts: Date.now(),
  }));
  return verdict;
}

// ── Monthly sweep (EventBridge number_release rule): release Twilio numbers of
// tenants whose subscription is dead past the grace window (trial + GRACE_BUFFER_DAYS). Decision logic is
// pure (number_release.mjs); this loop is only I/O. Per-team failures never
// abort the sweep.
async function releaseSweep() {
  const t = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }))).SecretString);
  const auth = "Basic " + Buffer.from(`${t.apiKeySid}:${t.apiKeySecret}`).toString("base64");
  let scanned = 0, released = 0, failed = 0, lastKey;
  do {
    const page = await ddb.send(new ScanCommand({
      TableName:                 process.env.TABLE_NAME,
      FilterExpression:          "begins_with(PK, :p) AND SK = :m AND attribute_exists(twilio_number_sid)",
      ExpressionAttributeValues: { ":p": "TEAM#", ":m": "METADATA" },
      ExclusiveStartKey:         lastKey,
    }));
    lastKey = page.LastEvaluatedKey;
    for (const team of page.Items ?? []) {
      scanned++;
      const verdict = isReleaseEligible(team);
      if (!verdict.release) continue;
      try {
        const resp = await fetch(releaseUrl(t.accountSid, team.twilio_number_sid), { method: "DELETE", headers: { Authorization: auth } });
        if (classifyReleaseResponse(resp.status) !== "done") throw new Error(`twilio ${resp.status}`);
        await ddb.send(new UpdateCommand({
          TableName:                 process.env.TABLE_NAME,
          Key:                       { PK: team.PK, SK: "METADATA" },
          // Audit trail kept: released_number/released_at answer "what was my
          // old number" if the customer returns after the grace window.
          UpdateExpression:          "REMOVE twilio_number, twilio_number_sid SET released_number = :n, released_at = :ts, updated_at = :ts",
          ExpressionAttributeValues: { ":n": team.twilio_number, ":ts": Date.now() },
        }));
        released++;
        console.log(JSON.stringify({ level: "INFO", event: "NUMBER_RELEASED", team: team.PK, number: `***${String(team.twilio_number).slice(-4)}`, ts: Date.now() }));
      } catch (err) {
        failed++;
        console.error(JSON.stringify({ level: "ERROR", event: "NUMBER_RELEASE_FAILED", team: team.PK, error: err.message, ts: Date.now() }));
      }
    }
  } while (lastKey);
  console.log(JSON.stringify({ level: "INFO", event: "NUMBER_RELEASE_SWEEP_DONE", scanned, released, failed, ts: Date.now() }));
  return { scanned, released, failed };
}

export const handler = async (event) => {
  // EventBridge scheduled invoke → number sweep; SQS records → Stripe cancels.
  if (event?.source === "aws.events") return releaseSweep();

  const batchItemFailures = [];

  for (const record of event.Records ?? []) {
    const intent = parseIntent(record.body);
    if (!intent) {
      // Poison message — log and drop (do NOT retry forever).
      console.error(JSON.stringify({ level: "ERROR", event: "BILLING_CLEANUP_POISON", body: String(record.body).slice(0, 200), ts: Date.now() }));
      continue;
    }
    if (intent.kind === "twilio_number_release") {
      try {
        if (await releaseNumberIntent(intent) === "retry") batchItemFailures.push({ itemIdentifier: record.messageId });
      } catch (err) {
        console.error(JSON.stringify({ level: "ERROR", event: "NUMBER_RELEASE_ERROR", numberSid: intent.number_sid, error: err.message, ts: Date.now() }));
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
      continue;
    }
    try {
      const resp = await fetch(
        `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(intent.subscription_id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${await getStripeKey()}` } },
      );
      const body = await resp.text().catch(() => "");
      const verdict = classifyCancelResponse(resp.status, body);
      console.log(JSON.stringify({
        level: verdict === "done" ? "INFO" : "WARN",
        event: verdict === "done" ? "BILLING_CLEANUP_CANCELED" : "BILLING_CLEANUP_RETRY",
        teamId: intent.team_id, subId: intent.subscription_id,
        status: resp.status, ts: Date.now(),
      }));
      if (verdict === "retry") batchItemFailures.push({ itemIdentifier: record.messageId });
    } catch (err) {
      console.error(JSON.stringify({ level: "ERROR", event: "BILLING_CLEANUP_ERROR", subId: intent.subscription_id, error: err.message, ts: Date.now() }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};
