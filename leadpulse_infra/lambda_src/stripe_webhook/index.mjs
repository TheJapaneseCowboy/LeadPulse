/**
 * STRIPE WEBHOOK LAMBDA
 * Validates Stripe signature, updates subscription_status on TEAM METADATA.
 * IAM role (lp-stripe-role) restricts to UpdateItem only — no read, no delete.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import crypto from "crypto";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecret() {
  if (Date.now() < _exp) return _sec;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }));
  _sec = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _sec;
}

function verifyStripeSignature(payload, sig, secret) {
  const parts = Object.fromEntries(sig.split(",").map(p => p.split("=")));
  const hmac  = crypto.createHmac("sha256", secret).update(`${parts.t}.${payload}`).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(parts.v1 ?? ""));
}

export const handler = async (event) => {
  const secrets = await getSecret();
  const sig     = event.headers?.["stripe-signature"] ?? "";

  if (!verifyStripeSignature(event.body, sig, secrets.webhook_signing_secret))
    return { statusCode: 400, body: "Invalid signature" };

  const stripeEvent = JSON.parse(event.body);
  const teamId      = stripeEvent.data?.object?.metadata?.team_id;
  if (!teamId) return { statusCode: 200, body: "no team_id" };

  const STATUS_MAP = {
    "customer.subscription.created":   "active",
    "customer.subscription.updated":   "active",
    "customer.subscription.deleted":   "canceled",
    "invoice.payment_failed":          "past_due",
  };
  const newStatus = STATUS_MAP[stripeEvent.type];
  if (!newStatus) return { statusCode: 200, body: "unhandled" };

  // UpdateItem on TEAM METADATA only — no other records (lp-stripe-role).
  await ddb.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET subscription_status = :s, updated_at = :t",
    ExpressionAttributeValues: { ":s": newStatus, ":t": Date.now() },
  }));

  console.log(JSON.stringify({ level: "INFO", event: "SUBSCRIPTION_UPDATED", teamId, status: newStatus, ts: Date.now() }));
  return { statusCode: 200, body: "ok" };
};
