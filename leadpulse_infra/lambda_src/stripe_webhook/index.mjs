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
 *       function never existed (the FUB email trigger has MOVED to onboarding completion (TC-2.04); it was formerly called
 *       on checkout.session.completed) and it threw on every checkout.
 * P2-3: Pool ID is read from SECRET_COGNITO (already in env) — no new env var.
 *
 * ── PRIOR FIXES (unchanged) ─────────────────────────────────────────────────
 * FIX A: provisioning Item omits null/empty GSI-key attributes (sparse index).
 * FIX B (historical): the FUB trigger used async 'Event' — it now lives in onboarding/index.mjs step 3c.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }         from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand, PutCommand, GetCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import {                          // KAN-70 — founders (local copy; drift-guarded in tests)
  COUNTER_KEY, reservationKey, founderRecord, founderRecordKey,
} from "./founders.mjs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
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
  verifyStripeSignature, subscriptionStatusForEvent, subscriptionStatusUpdateParams,
  stripeEventDedupItem, STRIPE_EVENT_DEDUP_CONDITION,
  buildTenantMetadataItem, TENANT_PROVISION_CONDITION,
  paymentVerified,   // payment gate: provision only on a verified initial payment (pure, tested)
  isE2ESession,      // Playwright E2E purchase (dev only): simulated tenant, no Twilio number, no founder slot
} from "./verify.mjs";
import { emitAnalytics, acquisitionFromMetadata, purchaseParams, ONBOARDING_VERSION } from "./analytics.mjs"; // GA4 sales intelligence: purchase + account_access_ready (pure, tested, byte-identical copy)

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

// GA4 Measurement Protocol secret ({ measurement_id, api_secret }); missing → events skipped.
let _ga4 = null, _ga4Exp = 0;
async function ga4Secret() {
  if (Date.now() < _ga4Exp) return _ga4;
  try { _ga4 = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_GA4 || "leadpulse/ga4/main" }))).SecretString || "{}"); }
  catch { _ga4 = null; }
  _ga4Exp = Date.now() + 300_000;
  return _ga4;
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
    // A2P 10DLC: a bare number is UNREGISTERED — US carriers filter its SMS.
    // Attaching it to the Messaging Service (whose campaign is registered)
    // inherits the campaign. Secret key: messaging_service_sid (Twilio console
    // → Messaging → Services). Fail-open with ERROR: a number that sends
    // filtered is still better than no number, and the log makes it fixable.
    if (t.messaging_service_sid) {
      try {
        await client.messaging.v1.services(t.messaging_service_sid)
          .phoneNumbers.create({ phoneNumberSid: purchased.sid });
      } catch (err) {
        console.error(JSON.stringify({ level: "ERROR", event: "A2P_ATTACH_FAILED", teamId, sid: purchased.sid, error: err.message, ts: Date.now() }));
      }
    } else {
      console.error(JSON.stringify({ level: "ERROR", event: "A2P_ATTACH_SKIPPED_NO_SERVICE_SID", teamId, hint: "add messaging_service_sid to the twilio secret", ts: Date.now() }));
    }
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

// FUB welcome email now fires from onboarding COMPLETION (TC-2.04 fix) —
// at payment time the Cognito user does not exist yet, so the 'sign in and
// connect FUB' email pointed at a login that could not work.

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
  // E2E (Playwright against dev): the tenant is provisioned SIMULATED — never in prod.
  const e2e  = isE2ESession(session, process.env.ENVIRONMENT);
  const item = buildTenantMetadataItem(session, now, { allowE2E: e2e });

  if (!item) {
    console.log(JSON.stringify({ level: "ERROR", event: "PROVISION_MISSING_TEAM_ID", ts: now }));
    return;
  }
  const teamId = item.team_id;
  const plan   = item.plan;
  // Private acquisition record (GA4 client id + first/last campaign touch),
  // carried from the consented browser through Stripe metadata. Absent when
  // analytics consent was declined — then no server event is ever sent.
  const acquisition = acquisitionFromMetadata(session.metadata ?? {});
  if (acquisition) item.analytics = acquisition;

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
  // E2E tenants never touch Twilio: the simulator captures their sends.
  if (e2e) console.log(JSON.stringify({ level: "INFO", event: "E2E_TENANT_PROVISIONED", teamId, ts: now }));
  else await provisionAndStoreTwilioNumber(teamId);

  console.log(JSON.stringify({
    level: "INFO", event: "TENANT_PROVISIONED",
    teamId, plan, customerId: item.stripe_customer_id, ts: now,
  }));
}

// Event-id idempotency (launch hardening): Stripe retries for up to 3 days and
// can deliver out of order. Marker is written only AFTER the event is fully
// applied, so a failed run (5xx below) is retried by Stripe and re-applied.
async function alreadyProcessed(eventId) {
  if (!eventId) return false;
  const r = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `STRIPEEVT#${eventId}`, SK: "EVENT" } }));
  return Boolean(r.Item);
}
async function markProcessed(eventId) {
  if (!eventId) return;
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME, Item: stripeEventDedupItem(eventId), ConditionExpression: STRIPE_EVENT_DEDUP_CONDITION,
  })).catch((err) => { if (err?.name !== "ConditionalCheckFailedException") throw err; });
}

export const handler = async (event) => {
  let stripeEvent = null;
  try {
    const secrets = await getSecret();
    const sig     = event.headers?.["stripe-signature"] ?? "";

    if (!verifyStripeSignature(event.body, sig, secrets.webhook_signing_secret)) {
      console.error('[Stripe Webhook] Invalid signature');
      return { statusCode: 400, body: "Invalid signature" };
    }

    stripeEvent = JSON.parse(event.body);
    const now   = Date.now();

    if (await alreadyProcessed(stripeEvent.id)) {
      console.log(JSON.stringify({ level: "INFO", event: "STRIPE_EVENT_DUPLICATE", id: stripeEvent.id, type: stripeEvent.type, ts: now }));
      return { statusCode: 200, body: "duplicate" };
    }

    // ── checkout.session.completed ───────────────────────────────────────────
    if (stripeEvent.type === 'checkout.session.completed') {
      const session = stripeEvent.data.object;
      const teamId  = session.metadata?.team_id;

      console.log(`[Stripe Webhook] checkout.session.completed: ${session.id}`);

      // ── Payment gate: provision ONLY on a verified initial payment. For the
      // no-trial Team plan the session must be "paid"; trial plans complete as
      // "no_payment_required" (card on file). Anything else (unpaid, failed,
      // async payment pending) grants nothing: no tenant row, no number, no
      // welcome mail. Acked with 200 so Stripe does not retry a non-payment;
      // a later paid session is a new event with its own session id.
      if (!paymentVerified(session)) {
        console.log(JSON.stringify({ level: "WARN", event: "CHECKOUT_NOT_PAID", teamId: teamId ?? null, payment_status: session.payment_status ?? null, plan: session.metadata?.plan ?? null, ts: Date.now() }));
        await markProcessed(stripeEvent.id);
        return { statusCode: 200, body: 'not paid' };
      }

      // Provisioning is idempotent (conditional puts). If it throws we return
      // 5xx (catch below) so Stripe RETRIES instead of leaving a paid customer
      // with no tenant — previously this was swallowed and acked with 200.
      await provisionNewTenant(session);

      // GA4 (non-fatal, deduplicated per session / per team): the INITIAL
      // purchase with Stripe's settled amount, and "account access ready"
      // the moment the entitlement exists. Skipped without analytics consent
      // (analytics.mjs: no client id → no event) and for e2e (simulated) tenants.
      if (teamId) {
        const acqTeam = { analytics: acquisitionFromMetadata(session.metadata ?? {}), simulated: isE2ESession(session, process.env.ENVIRONMENT) };
        const sessionCreatedMs = Number.isFinite(session.created) ? session.created * 1000 : Date.now();
        await emitAnalytics({ ddb, PutCommand, getSecret: ga4Secret, teamId, team: acqTeam, event: "purchase", params: purchaseParams(session), transition: session.id, timestampMs: sessionCreatedMs });
        await emitAnalytics({ ddb, PutCommand, getSecret: ga4Secret, teamId, team: acqTeam, event: "account_access_ready", params: { plan_id: session.metadata?.plan ?? "team", elapsed_seconds: Math.max(0, Math.round((Date.now() - sessionCreatedMs) / 1000)), onboarding_version: ONBOARDING_VERSION }, transition: "once" });
      }

      // KAN-70: consume the founder slot + stamp the team (non-fatal). Never for an E2E purchase.
      if (!isE2ESession(session, process.env.ENVIRONMENT)) await consumeFounderSlot(session, teamId);

      // Welcome + register-link email (non-fatal) — lets a paid-but-abandoned
      // customer finish onboarding via a signed resume link.
      await sendWelcomeEmail(teamId, session.customer_details?.email, session.customer_details?.name);

      await markProcessed(stripeEvent.id);
      return { statusCode: 200, body: 'provisioned' };
    }

    // ── KAN-70: abandoned founder checkout → release the reserved slot ──────
    if (stripeEvent.type === 'checkout.session.expired') {
      await releaseFounderSlot(stripeEvent.data.object);
      await markProcessed(stripeEvent.id);
      return { statusCode: 200, body: "released" };
    }

    // ── Subscription lifecycle events ────────────────────────────────────────
    const teamId = stripeEvent.data?.object?.metadata?.team_id;
    if (!teamId) {
      console.log(JSON.stringify({ level: "WARN", event: "WEBHOOK_NO_TEAM_ID", type: stripeEvent.type, ts: now }));
      return { statusCode: 200, body: "no team_id" };
    }

    // Status comes from data.object.status (pure + tested, verify.mjs) — an
    // `updated` no longer means "active" unconditionally.
    const newStatus = subscriptionStatusForEvent(stripeEvent.type, stripeEvent.data?.object);
    if (!newStatus) { await markProcessed(stripeEvent.id); return { statusCode: 200, body: "unhandled" }; }

    try {
      await ddb.send(new UpdateCommand(subscriptionStatusUpdateParams({
        tableName: process.env.TABLE_NAME, teamId, status: newStatus, eventCreatedS: stripeEvent.created, nowMs: now,
      })));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") {
        // Two reasons share the failed condition (verify.mjs SUBSCRIPTION_STATUS_CONDITION):
        //   • the tenant row does not exist yet — the lifecycle event overtook
        //     checkout.session.completed (Stripe does not order deliveries) or
        //     names a team that was never provisioned. 5xx → Stripe retries
        //     (up to 3 days); the retry applies once provisioning has run.
        //   • a newer event already applied — stale delivery, ack it.
        const existing = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
        if (!existing.Item) {
          console.log(JSON.stringify({ level: "WARN", event: "SUBSCRIPTION_EVENT_TENANT_MISSING", teamId, type: stripeEvent.type, id: stripeEvent.id, ts: now }));
          return { statusCode: 500, body: "tenant not provisioned yet" };
        }
        console.log(JSON.stringify({ level: "INFO", event: "SUBSCRIPTION_EVENT_STALE", teamId, type: stripeEvent.type, created: stripeEvent.created, ts: now }));
        await markProcessed(stripeEvent.id);
        return { statusCode: 200, body: "stale" };
      }
      console.error('[Stripe Webhook] subscription status update failed:', err.message);
      throw err;
    }

    console.log(JSON.stringify({ level: "INFO", event: "SUBSCRIPTION_UPDATED", teamId, status: newStatus, type: stripeEvent.type, ts: now }));
    await markProcessed(stripeEvent.id);
    return { statusCode: 200, body: "ok" };

  } catch (err) {
    // 5xx → Stripe retries with backoff (up to 3 days). Only signature
    // failures (400 above) and duplicates/stale events are acked without work.
    console.error('[Stripe Webhook] Unhandled error:', err.message, stripeEvent?.type ?? "", stripeEvent?.id ?? "");
    return { statusCode: 500, body: "error" };
  }
};
