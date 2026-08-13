/**
 * STRIPE WEBHOOK LAMBDA — Phase 2
 *
 * ── CHANGES IN THIS VERSION ─────────────────────────────────────────────────
 * P2-1: provisionNewTenant now creates the broker's Cognito user (AdminCreateUser)
 *       with custom:team_id + custom:role=broker, then AdminSetUserPassword
 *       (random, permanent) to clear FORCE_CHANGE_PASSWORD so Google / email-OTP /
 *       passkey first sign-in works. MessageAction=SUPPRESS — we send our own
 *       branded welcome email (Phase 3), not Cognito's default invite.
 * P2-2: DELETED the dead line `await triggerFubOnboardingEmail(...)` — that
 *       function never existed (real name is triggerFubSetupEmail, already called
 *       on checkout.session.completed) and it threw on every checkout.
 * P2-3: Pool ID is read from SECRET_COGNITO (already in env) — no new env var.
 *
 * ── PRIOR FIXES (unchanged) ─────────────────────────────────────────────────
 * FIX A: provisioning Item omits null/empty GSI-key attributes (sparse index).
 * FIX B: triggerFubSetupEmail uses async 'Event' (fire-and-forget).
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }         from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand, PutCommand, GetCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import {                          // KAN-70 — founders (local copy; drift-guarded in tests)
  COUNTER_KEY, reservationKey, founderRecord, founderRecordKey,
} from "./founders.mjs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
} from "@aws-sdk/client-cognito-identity-provider";   // P2-1
import { buildMailPayload, sendMail } from "./mailer.mjs";   // welcome + register-link email via Resend (SES prod access denied)
import crypto from "crypto";
import twilio from "twilio";   // D-2: number provisioning
import { numberPurchaseParams } from "./numbers.mjs";   // KAN-60: voice webhook on purchased numbers (pure, tested)
import {                       // payment-boundary helpers (KAN-66, pure/tested)
  verifyStripeSignature, subscriptionStatusFor,
  buildTenantMetadataItem, TENANT_PROVISION_CONDITION,
} from "./verify.mjs";

const ddb     = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm      = new SecretsManagerClient({});

async function resendKey() {
  try {
    const raw = (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_RESEND || "leadpulse/resend/main" }))).SecretString || "{}";
    return JSON.parse(raw).api_key ?? null;
  } catch { return null; }
}
const cognito = new CognitoIdentityProviderClient({});   // P2-1

// HS256 sign — SAME scheme as lambda_src/onboarding/token.mjs (which verifies it).
// Mints the resume token embedded in the welcome email's "finish setup" link.
function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

// Welcome email with a signed register link (NON-FATAL). Lets a customer who
// paid but closed the tab finish onboarding later — the link carries an
// identity token bound to their team_id + email. Needs SES (a verified
// appointmentturn.com identity + production access); failures are logged.
async function sendWelcomeEmail(teamId, email, name) {
  if (!email) return;
  try {
    const jwtKey = JSON.parse(
      (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_JWT }))).SecretString
    ).private_key;
    const token = signToken(
      { t: teamId, e: email.toLowerCase(), exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600 }, // 7-day window
      jwtKey,
    );
    const appBase = process.env.APP_BASE_URL || "https://app.appointmentturn.com";
    const link    = `${appBase}/dashboard?onboard_token=${encodeURIComponent(token)}`;
    const first   = (name || "").split(" ")[0];

    const mailRes = await sendMail(buildMailPayload({
      to: email,
      subject: "Welcome to AppointmentTurn — finish setting up your account",
      text: `Welcome${first ? ", " + first : ""}!\n\nYour payment is confirmed. Finish creating your account here (link valid 7 days):\n${link}\n\nIf you didn't sign up, ignore this email.`,
      html: `<p>Welcome${first ? ", " + first : ""}!</p><p>Your payment is confirmed. Finish creating your account:</p><p><a href="${link}">Set up my account</a></p><p style="color:#888;font-size:12px">Link valid for 7 days. If you didn't sign up, ignore this email.</p>`,
    }), await resendKey());
    if (!mailRes.ok) throw new Error(mailRes.error);
    console.log(JSON.stringify({ level: "INFO", event: "WELCOME_EMAIL_SENT", teamId, ts: Date.now() }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "WELCOME_EMAIL_FAILED", teamId, error: err.message, ts: Date.now() }));
  }
}

let _sec = {}, _exp = 0;
async function getSecret() {
  if (Date.now() < _exp) return _sec;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }));
  _sec = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _sec;
}

// D-2: Twilio secret (separate 5-min cache from the Stripe one).
let _twilio = null, _twilioExp = 0;
async function getTwilioSecret() {
  if (Date.now() < _twilioExp && _twilio) return _twilio;
  const r    = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }));
  _twilio    = JSON.parse(r.SecretString);
  _twilioExp = Date.now() + 300_000;
  return _twilio;
}

// ── D-2: provision a Twilio number for the tenant + point its inbound SMS
// webhook at our /v1/webhook/twilio route, then store the number on TEAM METADATA
// (the twilio-number-index GSI projects it, so inbound replies resolve to the team).
// NON-FATAL: requires a live, funded Twilio account with creds in SECRET_TWILIO
// and — for US SMS — an approved A2P 10DLC campaign. A failure logs ERROR and does
// NOT block tenant provisioning or the 200 ack.
async function provisionAndStoreTwilioNumber(teamId) {
  try {
    const t       = await getTwilioSecret();
    const client  = twilio(t.apiKeySid, t.apiKeySecret, { accountSid: t.accountSid });
    const webhook = process.env.TWILIO_INBOUND_WEBHOOK_URL; // https://api[.dev].appointmentturn.com/v1/webhook/twilio
    // KAN-60: point the number's voice webhook at the missed-call handler
    // (…/v1/webhook/twilio/voice). Optional — unset env keeps SMS-only config.
    const voiceWebhook = process.env.TWILIO_VOICE_WEBHOOK_URL ?? null;
    const [avail] = await client.availablePhoneNumbers("US").local.list({ smsEnabled: true, limit: 1 });
    if (!avail) {
      console.log(JSON.stringify({ level: "ERROR", event: "TWILIO_NO_NUMBER_AVAILABLE", teamId, ts: Date.now() }));
      return;
    }
    const purchased = await client.incomingPhoneNumbers.create(
      numberPurchaseParams(avail.phoneNumber, webhook, voiceWebhook),
    );
    await ddb.send(new UpdateCommand({
      TableName:                 process.env.TABLE_NAME,
      Key:                       { PK: `TEAM#${teamId}`, SK: "METADATA" },
      UpdateExpression:          "SET twilio_number = :n, twilio_number_sid = :s, updated_at = :t",
      ExpressionAttributeValues: { ":n": purchased.phoneNumber, ":s": purchased.sid, ":t": Date.now() },
    }));
    console.log(JSON.stringify({ level: "INFO", event: "TWILIO_NUMBER_PROVISIONED", teamId, number: `***${purchased.phoneNumber.slice(-4)}`, ts: Date.now() }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "TWILIO_PROVISION_FAILED", teamId, error: err.message, ts: Date.now() }));
  }
}

// P2-3: Broker pool ID, read from SECRET_COGNITO (5-min cache). Prefers an
// explicit broker_pool_id key; otherwise derives it from the issuer URL
// (pool ID is the final path segment of the issuer).
let _poolId = null, _poolExp = 0;
async function getBrokerPoolId() {
  if (Date.now() < _poolExp && _poolId) return _poolId;
  const r   = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }));
  const cfg = JSON.parse(r.SecretString);
  const poolId = cfg.broker_pool_id
    || (cfg.broker_issuer ? cfg.broker_issuer.split("/").pop() : null);
  if (!poolId) throw new Error("broker pool id not found in SECRET_COGNITO");
  _poolId  = poolId;
  _poolExp = Date.now() + 300_000;
  return _poolId;
}

// verifyStripeSignature / PLAN_MAX_AGENTS moved to ./verify.mjs (KAN-66) so the
// signature scheme and plan mapping are unit-tested in tests/stripe_webhook.test.mjs.

// ── HELPER: Trigger FUB setup email (async fire-and-forget) ──────────────────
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
    console.log(`[Stripe Webhook] FUB setup email dispatched for ${userEmail}`);
  } catch (err) {
    console.error('[Stripe Webhook] FUB invoke failed:', err.message);
  }
}

// ── P2-1 HELPER: Create the broker's Cognito user ────────────────────────────
// Non-fatal: a failure logs ERROR but does not break provisioning or the 200 ack.
async function createBrokerUser(teamId, email, name) {
  if (!email) {
    console.log(JSON.stringify({ level: "ERROR", event: "USER_CREATE_NO_EMAIL", teamId, ts: Date.now() }));
    return;
  }
  // ADD — emails are case-insensitive; store canonical form
  email = email.toLowerCase(); 

  let poolId;
  try {
    poolId = await getBrokerPoolId();
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "POOL_ID_LOOKUP_FAILED", teamId, error: err.message, ts: Date.now() }));
    return;
  }

  try {
    await cognito.send(new AdminCreateUserCommand({
      UserPoolId:    poolId,
      Username:      email,
      MessageAction: "SUPPRESS",                  // we send our own branded welcome email
      UserAttributes: [
        { Name: "email",          Value: email },
        { Name: "email_verified", Value: "true" },
        { Name: "name",           Value: name || "Broker" },
        { Name: "custom:team_id", Value: teamId },
        { Name: "custom:role",    Value: "broker" },
      ],
    }));

    // Clear FORCE_CHANGE_PASSWORD so Google / email-OTP / passkey first sign-in
    // works. Random permanent password the user never learns.
    await cognito.send(new AdminSetUserPasswordCommand({
      UserPoolId: poolId,
      Username:   email,
      Password:   crypto.randomBytes(24).toString("base64") + "Aa1!",
      Permanent:  true,
    }));

    console.log(JSON.stringify({ level: "INFO", event: "BROKER_USER_CREATED", teamId, email, ts: Date.now() }));
  } catch (err) {
    if (err.name === "UsernameExistsException") {
      console.log(JSON.stringify({ level: "INFO", event: "BROKER_USER_EXISTS", teamId, email, ts: Date.now() }));
      return;
    }
    console.error(JSON.stringify({ level: "ERROR", event: "BROKER_USER_CREATE_FAILED", teamId, email, error: err.message, ts: Date.now() }));
  }
}

// ── KAN-70: founder slot consume / release ───────────────────────────────────
// Consume on checkout.session.completed: reservation → permanent founder record
// + founder fields stamped on TEAM METADATA. NON-FATAL: a failure here logs
// ERROR but never blocks provisioning (the customer paid).
async function consumeFounderSlot(session, teamId) {
  const email = session.metadata?.founder_email;
  const grantType = session.metadata?.founder_grant;
  if (!email || !grantType) return;
  const now = Date.now();
  try {
    // Permanent record, idempotent under webhook retries: first write wins.
    // founder_number = monotonic consumed counter (registration order).
    let founderNumber = null;
    try {
      const r = await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: COUNTER_KEY,
        UpdateExpression: "ADD consumed :one",
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }));
      founderNumber = r.Attributes?.consumed ?? null;
      await ddb.send(new PutCommand({
        TableName: process.env.TABLE_NAME,
        Item: founderRecord(email, founderNumber, grantType),
        ConditionExpression: "attribute_not_exists(PK)",
      }));
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
      // Retry or resubscribe of an existing founder: reuse the original number,
      // and undo the counter bump we just made.
      await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME, Key: COUNTER_KEY,
        UpdateExpression: "ADD consumed :minus", ExpressionAttributeValues: { ":minus": -1 },
      }));
      const prior = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: founderRecordKey(email) }));
      founderNumber = prior.Item?.founder_number ?? null;
    }

    // Waitlist path: clear the in-flight reservation (slot stays counted in
    // slots_taken forever — that IS the consumption).
    if (grantType === "waitlist_first50") {
      await ddb.send(new DeleteCommand({
        TableName: process.env.TABLE_NAME, Key: reservationKey(email),
      })).catch(() => {});
    }

    // Stamp the team (provisionNewTenant has already written METADATA).
    await ddb.send(new UpdateCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      UpdateExpression: "SET founder = :t, founder_number = :n, founder_grant = :g, updated_at = :u",
      ExpressionAttributeValues: { ":t": true, ":n": founderNumber, ":g": grantType, ":u": now },
    }));
    console.log(JSON.stringify({ level: "INFO", event: "FOUNDER_CONSUMED", teamId, email, founderNumber, grantType, ts: now }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "FOUNDER_CONSUME_FAILED", teamId, email, error: err.message, ts: now }));
  }
}

// Release on checkout.session.expired: only the session that owns the
// reservation may release it (re-clicks rebind session_id to a newer session).
async function releaseFounderSlot(session) {
  const email = session.metadata?.founder_email;
  if (!email || session.metadata?.founder_grant !== "waitlist_first50") return;
  try {
    const res = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: reservationKey(email) }));
    if (!res.Item || res.Item.session_id !== session.id) return; // superseded or already consumed
    await ddb.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: reservationKey(email) }));
    await ddb.send(new UpdateCommand({
      TableName: process.env.TABLE_NAME,
      Key: COUNTER_KEY,
      UpdateExpression: "ADD slots_taken :minus",
      ConditionExpression: "slots_taken > :zero",
      ExpressionAttributeValues: { ":minus": -1, ":zero": 0 },
    }));
    console.log(JSON.stringify({ level: "INFO", event: "FOUNDER_RESERVATION_RELEASED", email, session: session.id, ts: Date.now() }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "FOUNDER_RELEASE_FAILED", email, error: err.message, ts: Date.now() }));
  }
}

// ── PROVISION: Write tenant records on checkout.session.completed ────────────
async function provisionNewTenant(session) {
  const now  = Date.now();
  // Item shape + plan→max_agents mapping are pure and tested (verify.mjs, KAN-66).
  const item = buildTenantMetadataItem(session, now);

  if (!item) {
    console.log(JSON.stringify({ level: "ERROR", event: "PROVISION_MISSING_TEAM_ID", ts: now }));
    return;
  }
  const teamId = item.team_id;
  const plan   = item.plan;

  try {
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: item,
      ConditionExpression: TENANT_PROVISION_CONDITION,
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
      ConditionExpression: TENANT_PROVISION_CONDITION,
    }));
    console.log(`[Provision] QUEUE#ROUND_ROBIN written for ${teamId}`);
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") {
      console.error('[Provision] QUEUE#ROUND_ROBIN write failed:', err.message);
      throw err;
    }
    console.log(`[Provision] QUEUE for ${teamId} already exists, skipping`);
  }

  // NOTE: the broker Cognito account is NO LONGER created here. The post-checkout
  // onboarding screen lets the customer choose their OWN login email (username ==
  // email is immutable in Cognito), so /v1/onboarding/complete creates the user
  // with the chosen email + password. Pre-creating with the checkout email here
  // would collide (UsernameExists) when the chosen email matches. createBrokerUser
  // is retained as a helper for ops/backfill but is intentionally not called.

  // D-2: provision + store the tenant's Twilio number (non-fatal; needs live Twilio + A2P).
  await provisionAndStoreTwilioNumber(teamId);

  console.log(JSON.stringify({
    level: "INFO", event: "TENANT_PROVISIONED",
    teamId, plan, customerId: item.stripe_customer_id, ts: now,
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
      const session = stripeEvent.data.object;
      const teamId  = session.metadata?.team_id;

      await triggerFubSetupEmail(
        teamId,
        session.customer_details?.email,
        session.customer_details?.name
      );

      console.log(`[Stripe Webhook] checkout.session.completed: ${session.id}`);

      try {
        await provisionNewTenant(session);
      } catch (err) {
        console.error('[Stripe Webhook] provisionNewTenant failed:', err.message);
      }

      // KAN-70: consume the founder slot + stamp the team (non-fatal).
      await consumeFounderSlot(session, teamId);

      // Welcome + register-link email (non-fatal) — lets a paid-but-abandoned
      // customer finish onboarding via a signed resume link.
      await sendWelcomeEmail(teamId, session.customer_details?.email, session.customer_details?.name);

      // P2-2: removed dead `triggerFubOnboardingEmail(...)` call that threw here.
      return { statusCode: 200, body: 'provisioned' };
    }

    // ── KAN-70: abandoned founder checkout → release the reserved slot ──────
    if (stripeEvent.type === 'checkout.session.expired') {
      await releaseFounderSlot(stripeEvent.data.object);
      return { statusCode: 200, body: "released" };
    }

    // ── Subscription lifecycle events ────────────────────────────────────────
    const teamId = stripeEvent.data?.object?.metadata?.team_id;
    if (!teamId) {
      console.log(JSON.stringify({ level: "WARN", event: "WEBHOOK_NO_TEAM_ID", type: stripeEvent.type, ts: now }));
      return { statusCode: 200, body: "no team_id" };
    }

    // Event → status mapping is pure and tested (verify.mjs, KAN-66).
    const newStatus = subscriptionStatusFor(stripeEvent.type);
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