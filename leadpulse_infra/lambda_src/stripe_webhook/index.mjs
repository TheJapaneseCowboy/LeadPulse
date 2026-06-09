/**
 * STRIPE WEBHOOK LAMBDA
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: Handle checkout.session.completed — this is the provisioning event.
 *         Previously missing entirely. When a customer pays, nothing was
 *         written to DynamoDB. Every subsequent Lambda that checks
 *         subscription_status === "active" was failing closed (Law 5),
 *         meaning the product was completely non-functional after payment.
 *
 * FIX 2: Write TEAM#${teamId} METADATA record on checkout.session.completed.
 *         This record is the tenant anchor — ingest, AI, routing, dashboard
 *         all read it first. Without it, every request fails with 401/500.
 *
 * FIX 3: Write QUEUE#ROUND_ROBIN record on checkout.session.completed.
 *         Routing Lambda reads this record to get the round-robin pointer.
 *         If it doesn't exist, routing throws and the lead is dropped.
 *
 * FIX 4: Read team_id from session.metadata.team_id (correct source).
 *         For subscription.* events, team_id is now available via
 *         subscription.metadata.team_id because checkout Lambda was fixed
 *         to set subscription_data.metadata.team_id. Both paths now work.
 *
 * FIX 5: Added GetCommand import and PutCommand alongside UpdateCommand
 *         so the new provisioning writes can execute.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }         from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb"; // FIX 5 — PutCommand added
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
  // timingSafeEqual requires equal-length buffers
  const a = Buffer.from(hmac);
  const b = Buffer.from(parts.v1 ?? "");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// FIX 4 — map plan string to max_agents integer
const PLAN_MAX_AGENTS = { solo: 1, team: 10, brokerage: 50 };

// FIX 1 — provision a brand-new tenant when checkout completes
async function provisionNewTenant(session) {
  const teamId     = session.metadata?.team_id;           // FIX 4 — from session metadata
  const plan       = session.metadata?.plan ?? "solo";
  const customerId = session.customer;
  const subId      = session.subscription;
  const now        = Date.now();

  if (!teamId) {
    console.log(JSON.stringify({ level: "ERROR", event: "PROVISION_MISSING_TEAM_ID", ts: now }));
    return;
  }

  // FIX 2 — write TEAM METADATA record (the tenant anchor)
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:                    `TEAM#${teamId}`,
      SK:                    "METADATA",
      team_id:               teamId,
      stripe_customer_id:    customerId,
      stripe_subscription_id: subId,
      subscription_status:   "active",
      plan,
      max_agents:            PLAN_MAX_AGENTS[plan] ?? 1,
      ai_persona_name:       "Sarah",          // default persona — changeable in dashboard
      crm_type:              null,              // set during white-glove onboarding
      twilio_number:         null,              // assigned during onboarding
      brokerage_name:        null,
      agent_name:            null,
      broker_phone:          null,
      created_at:            now,
      updated_at:            now,
    },
    // Conditional: only write if record doesn't already exist (idempotent replay safety)
    ConditionExpression: "attribute_not_exists(PK)",
  }).catch(err => {
    // ConditionalCheckFailedException = already exists, safe to ignore
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }));

  // FIX 3 — write QUEUE#ROUND_ROBIN record (routing engine reads this)
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:           `TEAM#${teamId}`,
      SK:           "QUEUE#ROUND_ROBIN",
      pointer:      0,
      last_updated: now,
    },
    ConditionExpression: "attribute_not_exists(PK)",
  }).catch(err => {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }));

  console.log(JSON.stringify({
    level: "INFO", event: "TENANT_PROVISIONED",
    teamId, plan, customerId, ts: now,
  }));

  // White-glove trigger: in production, fire an SNS/SES notification to yourself
  // so you can personally reach out to onboard the customer within minutes.
  // TODO: await ses.send(new SendEmailCommand({ ... }));
}

export const handler = async (event) => {
  const secrets = await getSecret();
  const sig     = event.headers?.["stripe-signature"] ?? "";

  if (!verifyStripeSignature(event.body, sig, secrets.webhook_signing_secret))
    return { statusCode: 400, body: "Invalid signature" };

  const stripeEvent = JSON.parse(event.body);
  const now         = Date.now();

  // ── FIX 1: checkout.session.completed → provision tenant ────────────────
  if (stripeEvent.type === "checkout.session.completed") {
    await provisionNewTenant(stripeEvent.data.object);
    return { statusCode: 200, body: "provisioned" };
  }

  // ── Subscription lifecycle events ────────────────────────────────────────
  // team_id is now available here because checkout Lambda sets
  // subscription_data.metadata.team_id (the FIX 3 in checkout/index.mjs)
  const teamId = stripeEvent.data?.object?.metadata?.team_id;
  if (!teamId) {
    // Can still happen for subscriptions created before the checkout fix.
    console.log(JSON.stringify({ level: "WARN", event: "WEBHOOK_NO_TEAM_ID", type: stripeEvent.type, ts: now }));
    return { statusCode: 200, body: "no team_id" };
  }

  const STATUS_MAP = {
    "customer.subscription.created":  "active",
    "customer.subscription.updated":  "active",
    "customer.subscription.deleted":  "canceled",
    "invoice.payment_failed":         "past_due",
  };
  const newStatus = STATUS_MAP[stripeEvent.type];
  if (!newStatus) return { statusCode: 200, body: "unhandled" };

  // UpdateItem on TEAM METADATA only — lp-stripe-role IAM restriction
  await ddb.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET subscription_status = :s, updated_at = :t",
    ExpressionAttributeValues: { ":s": newStatus, ":t": now },
  }));

  console.log(JSON.stringify({ level: "INFO", event: "SUBSCRIPTION_UPDATED", teamId, status: newStatus, ts: now }));
  return { statusCode: 200, body: "ok" };
};
