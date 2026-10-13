/**
 * ONBOARDING LAMBDA — post-checkout account setup (password-based, auto-login).
 *
 *   POST /v1/onboarding/start    { session_id }
 *       → verifies the Stripe Checkout session is PAID, finds the provisioned
 *         team, returns the prefilled email/name + a short-lived signed token.
 *         202 if the team isn't provisioned yet (webhook still running) — the
 *         screen polls. 409 if already onboarded.
 *
 *   POST /v1/onboarding/complete { token, email, name, phone, password }
 *       → verifies the token, creates the Cognito broker user with the CHOSEN
 *         email (username == email; editable per product decision), sets the
 *         password, writes broker_email/name/phone + onboarding_complete=true to
 *         the TEAM record (atomic, single-use), then AUTO-LOGS IN by issuing the
 *         same session cookies the dashboard uses.
 *
 * SECURITY
 *   - Both routes are PUBLIC (the user isn't logged in yet), so trust derives
 *     from the PAID Stripe session, not from the caller. The token is bound to
 *     team_id + session_id and signed with the JWT secret.
 *   - onboarding_complete is flipped with a conditional write, so a replayed
 *     token / double submit can onboard a team at most once (idempotent).
 *   - Password strength is enforced by the Cognito pool policy (min 12, mixed).
 */
import { signToken, verifyToken } from "./token.mjs";
import { toE164, validateProfile, welcomeSmsBody, welcomeSmsFrom } from "./profile.mjs";   // KAN-29 (pure, tested)
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand, CreateSecretCommand } from "@aws-sdk/client-secrets-manager";
import { randomBytes } from "node:crypto";
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminDeleteUserCommand,
  AdminInitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import Stripe from "stripe";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";   // TC-2.04 fix: FUB welcome fires here, post-account-creation
import twilio from "twilio";
import { makeSmsSender } from "./sms_provider.mjs";   // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { emitAnalytics } from "./analytics.mjs";      // GA4: sign_up once the login really exists (pure, tested, byte-identical copy)
import { withStatusCallback } from "./delivery.mjs";   // every real send carries the Twilio statusCallback (pure, tested)

const ddb     = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm      = new SecretsManagerClient({});
const cognito = new CognitoIdentityProviderClient({});
const lam     = new LambdaClient({});

// Welcome SMS — NON-FATAL. Needs the team's provisioned twilio_number (FROM) and
// Twilio creds in SECRET_TWILIO. A failure (no number, A2P not approved, bad
// number) is logged and never blocks onboarding.
async function sendWelcomeSms(team, toRaw, name) {
  const to = toE164(toRaw);
  if (!to) {
    console.log(JSON.stringify({ level: "WARN", event: "WELCOME_SMS_SKIPPED", reason: "bad_to", ts: Date.now() }));
    return;
  }
  try {
    const t = await getSecret(process.env.SECRET_TWILIO);
    // The welcome SMS is a PLATFORM → customer message, so it sends from the
    // platform's own AppointmentTurn number (twilio secret `platform_number`),
    // NEVER the tenant's per-team number (unapproved until its A2P registration
    // is live). No platform number configured → skipped; the welcome e-mail
    // already carries the message. (Pure + tested — KAN-29.)
    const from = welcomeSmsFrom(t, team);
    if (!from) {
      console.log(JSON.stringify({ level: "WARN", event: "WELCOME_SMS_SKIPPED", reason: "no_from_number", ts: Date.now() }));
      return;
    }
    const client = twilio(t.apiKeySid, t.apiKeySecret, { accountSid: t.accountSid });
    const sendSms = makeSmsSender({
      sendReal: (m) => client.messages.create(withStatusCallback(m, process.env.API_BASE_URL)),
      putSim:   (Item) => ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item })),
      log: (o) => console.log(JSON.stringify(o)),
    });
    await sendSms({
      team, teamId: team?.team_id,
      from,
      to,
      body: welcomeSmsBody(name),
      purpose: "broker",
    });
    console.log(JSON.stringify({ level: "INFO", event: "WELCOME_SMS_SENT", to: `***${to.slice(-4)}`, ts: Date.now() }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "WELCOME_SMS_FAILED", error: err.message, ts: Date.now() }));
  }
}

const COOKIE_DOMAIN   = ".appointmentturn.com";
const SESSION_MAX_AGE = 3600;
const TOKEN_TTL_SEC   = 900; // 15-min onboarding window

// ── secret cache (5 min) ──────────────────────────────────────────────────────
const cache = new Map();
let cacheExp = 0;
async function getSecret(id) {
  if (Date.now() > cacheExp) { cache.clear(); cacheExp = Date.now() + 300_000; }
  if (!cache.has(id)) {
    const r = await sm.send(new GetSecretValueCommand({ SecretId: id }));
    cache.set(id, JSON.parse(r.SecretString));
  }
  return cache.get(id);
}
const getStripe   = async () => new Stripe((await getSecret(process.env.SECRET_STRIPE)).secret_key, { apiVersion: "2023-10-16" });
const getJwtKey   = async () => (await getSecret(process.env.SECRET_JWT)).private_key;
async function getCognito() {
  const cfg    = await getSecret(process.env.SECRET_COGNITO);
  const poolId = cfg.broker_pool_id   || (cfg.broker_issuer ? cfg.broker_issuer.split("/").pop() : null);
  const client = cfg.broker_client_id;
  if (!poolId || !client) throw new Error("cognito config incomplete");
  return { poolId, client };
}

const json = (status, body, cookies) => {
  const out = { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  if (cookies) out.cookies = cookies;
  return out;
};

async function teamItem(teamId) {
  const r = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
  return r.Item || null;
}

// ── POST /v1/onboarding/start ─────────────────────────────────────────────────
// Two entry points, both proving the caller paid:
//   { session_id }    — fresh from Stripe success URL (verify the session is paid)
//   { onboard_token } — the signed resume link from the welcome email (verify sig)
async function start(event) {
  const { session_id, onboard_token } = JSON.parse(event.body ?? "{}");

  let teamId, prefillEmail = "", prefillName = "";

  if (onboard_token) {
    const claims = verifyToken(onboard_token, await getJwtKey());
    if (!claims?.t) return json(401, { error: "invalid_or_expired_link" });
    teamId       = claims.t;
    prefillEmail = claims.e ?? "";
  } else if (session_id) {
    const stripe = await getStripe();
    let session;
    try { session = await stripe.checkout.sessions.retrieve(session_id); }
    catch { return json(404, { error: "session_not_found" }); }
    if (session.payment_status !== "paid") return json(402, { error: "not_paid" });
    teamId       = session.metadata?.team_id;
    prefillEmail = session.customer_details?.email ?? "";
    prefillName  = session.customer_details?.name  ?? "";
    if (!teamId) return json(409, { error: "no_team_on_session" });
  } else {
    return json(400, { error: "missing session_id or onboard_token" });
  }

  const team = await teamItem(teamId);
  if (!team) return json(202, { status: "provisioning" });            // webhook still running → poll
  if (team.onboarding_complete) return json(409, { error: "already_onboarded" });

  // Short-lived token the /complete step consumes (independent of how we got here).
  const token = signToken(
    { t: teamId, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC },
    await getJwtKey(),
  );

  return json(200, { token, email: prefillEmail, name: prefillName });
}

// ── POST /v1/onboarding/complete ──────────────────────────────────────────────
async function complete(event) {
  const { token, email, name, phone, password } = JSON.parse(event.body ?? "{}");

  const claims = verifyToken(token, await getJwtKey());
  if (!claims) return json(401, { error: "invalid_or_expired_token" });

  const teamId = claims.t;

  // Validation contract extracted to ./profile.mjs (KAN-29) — same checks, same
  // order, same error codes as before. broker_phone is stored as E.164 so the
  // downstream sends that reuse it (ai escalation SMS, routing solo-broker
  // claim SMS) always get a dialable number.
  const v = validateProfile({ email, name, phone, password });
  if (!v.ok) return json(400, { error: v.error });
  const mail = v.email;
  const nm   = v.name;
  const ph   = v.phoneE164 || v.phone;

  // Re-verify the team exists and isn't already onboarded (defense in depth).
  const team = await teamItem(teamId);
  if (!team) return json(409, { error: "team_missing" });
  if (team.onboarding_complete) return json(409, { error: "already_onboarded" });

  const { poolId, client } = await getCognito();

  // 1) Create the broker user with the CHOSEN email (username == email).
  try {
    await cognito.send(new AdminCreateUserCommand({
      UserPoolId:    poolId,
      Username:      mail,
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email",          Value: mail },
        { Name: "email_verified", Value: "true" },
        { Name: "name",           Value: nm },
        { Name: "custom:team_id", Value: teamId },
        { Name: "custom:role",    Value: "broker" },
      ],
    }));
  } catch (err) {
    if (err.name === "UsernameExistsException") return json(409, { error: "email_in_use" });
    throw err;
  }

  // 2) Set the chosen password (permanent — clears FORCE_CHANGE_PASSWORD).
  // validateProfile pre-checks the full policy, but if Cognito still rejects,
  // ROLL BACK the just-created user — otherwise this email is stranded in
  // email_in_use forever (2026-08-18 UAT finding).
  try {
    await cognito.send(new AdminSetUserPasswordCommand({
      UserPoolId: poolId, Username: mail, Password: password, Permanent: true,
    }));
  } catch (err) {
    try { await cognito.send(new AdminDeleteUserCommand({ UserPoolId: poolId, Username: mail })); }
    catch (rb) { console.error(JSON.stringify({ level: "ERROR", event: "ONBOARDING_ROLLBACK_FAILED", error: rb.message, ts: Date.now() })); }
    if (err.name === "InvalidPasswordException") return json(400, { error: "weak_password" });
    throw err;
  }

  // 3) Persist profile + flip the gate atomically (single-use).
  try {
    await ddb.send(new UpdateCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      UpdateExpression: "SET onboarding_complete = :t, broker_email = :e, broker_name = :n, broker_phone = :p, updated_at = :u",
      ConditionExpression: "attribute_not_exists(onboarding_complete) OR onboarding_complete = :f",
      ExpressionAttributeValues: { ":t": true, ":f": false, ":e": mail, ":n": nm, ":p": ph, ":u": Date.now() },
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return json(409, { error: "already_onboarded" });
    throw err;
  }

  // 3b) Welcome SMS (non-fatal — never blocks onboarding or auto-login).
  await sendWelcomeSms(team, ph, nm);

  // 3c) FUB connect email (non-fatal, fire-and-forget). Moved here from
  // stripe_webhook (TC-2.04): at payment time the Cognito user does not exist
  // yet, so the "sign in and connect Follow Up Boss" email pointed at a login
  // that could not work. Now it sends only once the account is real.
  try {
    await lam.send(new InvokeCommand({
      FunctionName: `leadpulse-${process.env.ENVIRONMENT || "dev"}-fub_oauth_init`,
      InvocationType: "Event",
      Payload: JSON.stringify({ team_id: teamId, user_email: mail, user_name: nm }),
    }));
  } catch (err) {
    console.error(JSON.stringify({ level: "WARN", event: "FUB_WELCOME_TRIGGER_FAILED", error: err.message, ts: Date.now() }));
  }

  // 3d) Per-tenant webhook HMAC secret (non-fatal, idempotent). Lead intake via
  // POST /v1/webhook/ingest/{teamId} validates against leadpulse/webhook/<teamId>
  // (ingest/index.mjs) — without this record every customer needs a manual
  // Secrets Manager op before website leads flow. Found during TC-3.01 prep.
  try {
    await sm.send(new CreateSecretCommand({
      Name: `leadpulse/webhook/${teamId}`,
      SecretString: JSON.stringify({ hmac_secret: randomBytes(32).toString("hex") }),
    }));
  } catch (err) {
    if (err.name !== "ResourceExistsException") {
      console.error(JSON.stringify({ level: "ERROR", event: "WEBHOOK_SECRET_CREATE_FAILED", team: teamId, error: err.message, ts: Date.now() }));
    }
  }

  // 4) Auto-login: authenticate server-side and set the dashboard session cookies.
  let idToken;
  try {
    const auth = await cognito.send(new AdminInitiateAuthCommand({
      UserPoolId:     poolId,
      ClientId:       client,
      AuthFlow:       "ADMIN_USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: mail, PASSWORD: password },
    }));
    idToken = auth.AuthenticationResult?.IdToken;
  } catch (err) {
    // Account is set up; the user can still log in manually if auto-login fails.
    console.error(JSON.stringify({ level: "WARN", event: "AUTO_LOGIN_FAILED", error: err.message, ts: Date.now() }));
    return json(200, { ok: true, auto_login: false });
  }

  const cookies = idToken ? [
    `at_session=${idToken}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; HttpOnly; SameSite=Lax`,
    `at_auth=1; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; SameSite=Lax`,
  ] : undefined;

  // GA4 sign_up: the account registration really completed (Cognito user +
  // onboarding_complete flipped above). Non-fatal, once per team, consent-gated.
  await emitAnalytics({ ddb, PutCommand, getSecret: async () => { try { return await getSecret(process.env.SECRET_GA4 || "leadpulse/ga4/main"); } catch { return null; } }, teamId, team, event: "sign_up", params: { method: "password", plan_id: team.plan ?? "team" }, transition: "once" });

  return json(200, { ok: true, auto_login: Boolean(idToken) }, cookies);
}

export const handler = async (event) => {
  try {
    const route = event.requestContext?.routeKey ?? event.rawPath ?? "";
    if (route.includes("/onboarding/complete")) return await complete(event);
    if (route.includes("/onboarding/start"))    return await start(event);
    return json(404, { error: "not_found" });
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "ONBOARDING_ERROR", error: err.message, ts: Date.now() }));
    return json(500, { error: "internal" });
  }
};
