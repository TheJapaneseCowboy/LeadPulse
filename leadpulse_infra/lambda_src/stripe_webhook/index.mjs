/**
 * STRIPE WEBHOOK LAMBDA — FINAL
 *
 * ── FIXES IN THIS VERSION ───────────────────────────────────────────────────
 * FIX A: Removed twilio_number / crm_type / etc. from the provisioning Item.
 *        DynamoDB sparse-GSI rule: a GSI key attribute may NOT be null OR an
 *        empty string. The only valid way to keep a record OUT of the index is
 *        to OMIT the attribute entirely. The TEAM METADATA record should not be
 *        in twilio-number-index anyway (that index is for lead routing).
 *        These fields get written later, during white-glove onboarding.
 *
 * FIX B: triggerFubSetupEmail uses async 'Event' (fire-and-forget) so email
 *        latency never delays the webhook ack to Stripe. SES errors surface in
 *        the fub_api_setup log stream, not here.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }         from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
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
  const a = Buffer.from(hmac);
  const b = Buffer.from(parts.v1 ?? "");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const PLAN_MAX_AGENTS = { solo: 1, team: 10, brokerage: 50 };

// ── HELPER: Trigger FUB API setup email (async fire-and-forget) ──────────────
async function triggerFubSetupEmail(teamId, userEmail, userName) {
  if (!userEmail) {
    console.log('[Stripe Webhook] No user_email — skipping FUB email');
    return;
  }
  try {
    const lambdaClient = new LambdaClient({});
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: `${process.env.FUNCTION_PREFIX || 'leadpulse-dev'}-fub_oauth_init`,
        InvocationType: 'Event',
        Payload: JSON.stringify({
          team_id: teamId,
          user_email: userEmail,
          user_name: userName || 'User',
        }),
      })
    );
    // Async 'Event' invoke: returns 202 immediately, no payload. SES errors (if any)
    // surface in the fub_api_setup log stream, not here.
    console.log(`[Stripe Webhook] FUB setup email dispatched for ${userEmail}`);
  } catch (err) {
    console.error('[Stripe Webhook] FUB invoke failed:', err.message);
    // Do not re-throw — webhook should still succeed
  }
}

// ── PROVISION: Write tenant records on checkout.session.completed ────────────
async function provisionNewTenant(session) {
  const teamId     = session.metadata?.team_id;
  const plan       = session.metadata?.plan ?? "solo";
  const customerId = session.customer;
  const subId      = session.subscription;
  const now        = Date.now();

  if (!teamId) {
    console.log(JSON.stringify({ level: "ERROR", event: "PROVISION_MISSING_TEAM_ID", ts: now }));
    return;
  }

  // FIX A: Only include attributes with real values.
  // twilio_number, crm_type, brokerage_name, agent_name, broker_phone are
  // OMITTED — they are GSI keys or optional fields set later during onboarding.
  // Including them as null/"" violates the DynamoDB sparse-index constraint.
  try {
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: {
        PK:                     `TEAM#${teamId}`,
        SK:                     "METADATA",
        team_id:                teamId,
        stripe_customer_id:     customerId,
        stripe_subscription_id: subId,
        subscription_status:    "active",
        plan,
        max_agents:             PLAN_MAX_AGENTS[plan] ?? 1,
        ai_persona_name:        "Sarah",
        created_at:             now,
        updated_at:             now,
        // twilio_number  — OMITTED (GSI key; assigned during onboarding)
        // crm_type       — OMITTED (set during onboarding)
        // brokerage_name — OMITTED
        // agent_name     — OMITTED
        // broker_phone   — OMITTED
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }));
    console.log(`[Provision] TEAM#${teamId} METADATA written`);
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") {
      console.error('[Provision] TEAM METADATA write failed:', err.message);
      throw err;
    }
    console.log(`[Provision] TEAM#${teamId} already exists, skipping`);
  }

  try {
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: {
        PK:           `TEAM#${teamId}`,
        SK:           "QUEUE#ROUND_ROBIN",
        pointer:      0,
        last_updated: now,
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }));
    console.log(`[Provision] QUEUE#ROUND_ROBIN written for ${teamId}`);
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") {
      console.error('[Provision] QUEUE#ROUND_ROBIN write failed:', err.message);
      throw err;
    }
    console.log(`[Provision] QUEUE for ${teamId} already exists, skipping`);
  }

  console.log(JSON.stringify({
    level: "INFO", event: "TENANT_PROVISIONED",
    teamId, plan, customerId, ts: now,
  }));
}

export const handler = async (event) => {
  try {
    const secrets = await getSecret();
    const sig     = event.headers?.["stripe-signature"] ?? "";

    if (!verifyStripeSignature(event.body, sig, secrets.webhook_signing_secret)) {
      console.error('[Stripe Webhook] Invalid signature');
      return { statusCode: 400, body: "Invalid signature" };
    }

    const stripeEvent = JSON.parse(event.body);
    const now         = Date.now();

    // ── checkout.session.completed ───────────────────────────────────────────
    if (stripeEvent.type === 'checkout.session.completed') {
      const session   = stripeEvent.data.object;
      const teamId    = session.metadata?.team_id;
      const userEmail = session.customer_email || session.metadata?.user_email;
      const userName  = session.metadata?.user_name || 'User';

      console.log(`[Stripe Webhook] checkout.session.completed: ${session.id}`);

      try {
        await provisionNewTenant(session);
      } catch (err) {
        console.error('[Stripe Webhook] provisionNewTenant failed:', err.message);
      }

      await triggerFubOnboardingEmail(teamId, userEmail, userName);
      return { statusCode: 200, body: 'provisioned' };
    }

    // ── Subscription lifecycle events ────────────────────────────────────────
    const teamId = stripeEvent.data?.object?.metadata?.team_id;
    if (!teamId) {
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

    // Backup FUB trigger on subscription.created
    if (stripeEvent.type === 'customer.subscription.created') {
      const subscription = stripeEvent.data.object;
      const userEmail = subscription.metadata?.user_email;
      const userName  = subscription.metadata?.user_name;
      await triggerFubSetupEmail(teamId, userEmail, userName);
    }

    try {
      await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
        UpdateExpression: "SET subscription_status = :s, updated_at = :t",
        ExpressionAttributeValues: { ":s": newStatus, ":t": now },
      }));
    } catch (err) {
      console.error('[Stripe Webhook] subscription status update failed:', err.message);
      throw err;
    }

    console.log(JSON.stringify({ level: "INFO", event: "SUBSCRIPTION_UPDATED", teamId, status: newStatus, ts: now }));
    return { statusCode: 200, body: "ok" };

  } catch (err) {
    console.error('[Stripe Webhook] Unhandled error:', err.message);
    return { statusCode: 200, body: "error logged" };
  }
};