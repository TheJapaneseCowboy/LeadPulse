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
import crypto from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminInitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import Stripe from "stripe";
import twilio from "twilio";

const ddb     = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm      = new SecretsManagerClient({});
const cognito = new CognitoIdentityProviderClient({});

// Best-effort E.164 (US default) — Twilio requires it.
function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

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
    // NOT the tenant's per-team lead-routing number. Falls back to the team
    // number only if no platform number is configured.
    const from = t.platform_number || team?.twilio_number;
    if (!from) {
      console.log(JSON.stringify({ level: "WARN", event: "WELCOME_SMS_SKIPPED", reason: "no_from_number", ts: Date.now() }));
      return;
    }
    const client = twilio(t.apiKeySid, t.apiKeySecret, { accountSid: t.accountSid });
    await client.messages.create({
      from,
      to,
      body: `Welcome to AppointmentTurn${name ? ", " + name.split(" ")[0] : ""}! Your account is ready. Reply STOP to opt out.`,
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

// ── tiny HS256 JWT (same scheme as routing/escalation claim tokens) ──────────
function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body   = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig    = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}
function verifyToken(token, secret) {
  const p = String(token || "").split(".");
  if (p.length !== 3) return null;
  const sig = crypto.createHmac("sha256", secret).update(`${p[0]}.${p[1]}`).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(p[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const payload = JSON.parse(Buffer.from(p[1], "base64url").toString());
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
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
async function start(event) {
  const { session_id } = JSON.parse(event.body ?? "{}");
  if (!session_id) return json(400, { error: "missing session_id" });

  const stripe  = await getStripe();
  let session;
  try { session = await stripe.checkout.sessions.retrieve(session_id); }
  catch { return json(404, { error: "session_not_found" }); }

  if (session.payment_status !== "paid") return json(402, { error: "not_paid" });

  const teamId = session.metadata?.team_id;
  if (!teamId) return json(409, { error: "no_team_on_session" });

  const team = await teamItem(teamId);
  if (!team) return json(202, { status: "provisioning" });            // webhook still running → poll
  if (team.onboarding_complete) return json(409, { error: "already_onboarded" });

  const token = signToken(
    { t: teamId, s: session_id, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC },
    await getJwtKey(),
  );

  return json(200, {
    token,
    email: session.customer_details?.email ?? "",
    name:  session.customer_details?.name  ?? "",
  });
}

// ── POST /v1/onboarding/complete ──────────────────────────────────────────────
async function complete(event) {
  const { token, email, name, phone, password } = JSON.parse(event.body ?? "{}");

  const claims = verifyToken(token, await getJwtKey());
  if (!claims) return json(401, { error: "invalid_or_expired_token" });

  const teamId = claims.t;
  const mail   = String(email || "").trim().toLowerCase();
  const nm     = String(name  || "").trim();
  const ph     = String(phone || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return json(400, { error: "invalid_email" });
  if (!nm)                                      return json(400, { error: "missing_name" });
  if (ph.replace(/\D/g, "").length < 10)        return json(400, { error: "invalid_phone" });
  if (String(password || "").length < 12)       return json(400, { error: "weak_password" });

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
  await cognito.send(new AdminSetUserPasswordCommand({
    UserPoolId: poolId, Username: mail, Password: password, Permanent: true,
  }));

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
