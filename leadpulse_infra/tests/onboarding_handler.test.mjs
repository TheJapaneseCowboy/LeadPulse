/**
 * Payment-first onboarding — the REAL lambda_src/onboarding/index.mjs against
 * the in-memory fakes (AWS SDK, Twilio, Stripe).
 *
 * The gate: nothing about an account exists before a VERIFIED payment.
 *   - /start with a session Stripe reports as unpaid → 402, no token.
 *   - /start with an unknown session (a forged success redirect) → 404.
 *   - /start with a forged or expired resume link → 401.
 *   - /start with a paid session whose tenant the webhook has not written yet → 202 (poll), no token.
 *   - /start with a paid session + provisioned tenant → 200 + short-lived token.
 *   - /complete with that token creates the Cognito login, flips
 *     onboarding_complete once (replay → 409), writes the webhook secret,
 *     fires the FUB connect e-mail invoke, logs the broker in. The welcome SMS
 *     is skipped when no platform number is configured (never the tenant number).
 *   - /complete with a token signed with another key → 401 (no user created).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";
import { stripeFake, resetStripe } from "./_helpers/fake_stripe.mjs";
import { signToken } from "../lambda_src/onboarding/token.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.SECRET_STRIPE  = "leadpulse/test/stripe";
process.env.SECRET_JWT     = "leadpulse/test/jwt";
process.env.SECRET_COGNITO = "leadpulse/test/cognito";
process.env.SECRET_TWILIO  = "leadpulse/test/twilio";
process.env.API_BASE_URL   = "https://api.test.invalid";
process.env.ENVIRONMENT    = "test";

const { handler } = await import("../lambda_src/onboarding/index.mjs");

const TABLE = process.env.TABLE_NAME;
const TEAM  = "TEAM-dddddddddddddddddddddddd";
const JWT   = "jwt-secret-for-tests";
const META  = () => getRow(TABLE, `TEAM#${TEAM}`, "METADATA");

function setup() {
  resetFake(); resetTwilio(); resetStripe();
  fake.secrets.set(process.env.SECRET_STRIPE,  { secret_key: "sk_test_fake" });
  fake.secrets.set(process.env.SECRET_JWT,     { private_key: JWT });
  fake.secrets.set(process.env.SECRET_COGNITO, { broker_pool_id: "us-east-1_test", broker_client_id: "client-test" });
  fake.secrets.set(process.env.SECRET_TWILIO,  { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" }); // no platform_number → welcome SMS skipped
}
const session = (over = {}) => ({ id: "cs_paid_1", object: "checkout.session", payment_status: "paid", metadata: { team_id: TEAM, plan: "team" }, customer_details: { email: "broker@example.com", name: "Pat Broker" }, ...over });
const provisioned = (over = {}) => seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", onboarding_complete: false, plan: "team", max_agents: 10, ...over });
const req = (route, body) => ({ requestContext: { routeKey: route, http: { sourceIp: "203.0.113.9" } }, body: JSON.stringify(body) });
async function run(ev) {
  const q = mock.method(console, "log", () => {}); const e = mock.method(console, "error", () => {});
  try { const r = await handler(ev); return { ...r, json: r.body ? JSON.parse(r.body) : null }; }
  finally {
    run.lastLogs = [...q.mock.calls, ...e.mock.calls].map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: String(c.arguments[0]) }; } });
    q.mock.restore(); e.mock.restore();
  }
}
const PROFILE = { email: "broker@example.com", name: "Pat Broker", phone: "(512) 555-0142", password: "Correct-Horse-Battery-9" };

// ── /start: no access before verified payment ────────────────────────────────
test("start: Stripe says unpaid → 402 not_paid, no token, nothing created", async () => {
  setup(); stripeFake.sessions.set("cs_unpaid", session({ id: "cs_unpaid", payment_status: "unpaid" })); provisioned();
  const r = await run(req("POST /v1/onboarding/start", { session_id: "cs_unpaid" }));
  assert.equal(r.statusCode, 402); assert.equal(r.json.error, "not_paid"); assert.equal(r.json.token, undefined);
  assert.equal(fake.cognito.length, 0);
});
test("start: unknown session id (a forged success redirect) → 404; a bare request → 400", async () => {
  setup();
  const r = await run(req("POST /v1/onboarding/start", { session_id: "cs_i_made_this_up" }));
  assert.equal(r.statusCode, 404); assert.equal(r.json.error, "session_not_found");
  assert.equal(stripeFake.calls.filter((c) => c.op === "sessions.retrieve").length, 1, "verified against Stripe, not trusted from the client");
  const r2 = await run(req("POST /v1/onboarding/start", {}));
  assert.equal(r2.statusCode, 400);
});
test("start: a resume link signed with the wrong key, or expired, → 401", async () => {
  setup(); provisioned();
  const forged = signToken({ t: TEAM, e: "x@example.com", exp: Math.floor(Date.now() / 1000) + 600 }, "not-our-key");
  const r = await run(req("POST /v1/onboarding/start", { onboard_token: forged }));
  assert.equal(r.statusCode, 401);
  const expired = signToken({ t: TEAM, e: "x@example.com", exp: Math.floor(Date.now() / 1000) - 10 }, JWT);
  const r2 = await run(req("POST /v1/onboarding/start", { onboard_token: expired }));
  assert.equal(r2.statusCode, 401);
});
test("start: paid session but the webhook has not provisioned the tenant yet → 202 provisioning (the screen polls), no token", async () => {
  setup(); stripeFake.sessions.set("cs_paid_1", session());
  const r = await run(req("POST /v1/onboarding/start", { session_id: "cs_paid_1" }));
  assert.equal(r.statusCode, 202); assert.equal(r.json.status, "provisioning"); assert.equal(r.json.token, undefined);
});
test("start: paid session + provisioned tenant → 200 with a short-lived token and the Stripe e-mail prefilled", async () => {
  setup(); stripeFake.sessions.set("cs_paid_1", session()); provisioned();
  const r = await run(req("POST /v1/onboarding/start", { session_id: "cs_paid_1" }));
  assert.equal(r.statusCode, 200); assert.ok(r.json.token); assert.equal(r.json.email, "broker@example.com");
});

// ── /complete: the login exists only after the paid gate ─────────────────────
async function startToken() {
  stripeFake.sessions.set("cs_paid_1", session()); provisioned();
  const r = await run(req("POST /v1/onboarding/start", { session_id: "cs_paid_1" }));
  return r.json.token;
}
test("complete: creates the broker login once, flips onboarding_complete, writes the webhook secret, fires the FUB connect e-mail, logs in; replay → 409", async () => {
  setup();
  const token = await startToken();
  const r = await run(req("POST /v1/onboarding/complete", { token, ...PROFILE }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.json));
  assert.ok(Array.isArray(r.cookies) && r.cookies.length > 0, "session cookies set (auto-login)");
  assert.deepEqual(fake.cognito.map((c) => c.name), ["AdminCreateUserCommand", "AdminSetUserPasswordCommand", "AdminInitiateAuthCommand"]);
  assert.equal(fake.cognito[0].input.Username, "broker@example.com");
  const m = META();
  assert.equal(m.onboarding_complete, true); assert.equal(m.broker_email, "broker@example.com"); assert.equal(m.broker_phone, "+15125550142");
  assert.ok(fake.secrets.has(`leadpulse/webhook/${TEAM}`), "per-tenant webhook HMAC secret created");
  assert.equal(fake.invocations.length, 1); assert.match(fake.invocations[0].FunctionName, /fub_oauth_init$/); assert.equal(fake.invocations[0].InvocationType, "Event");
  assert.equal(twilioFake.sent.length, 0, "no platform number configured → welcome SMS skipped, never sent from the tenant number");
  assert.ok(run.lastLogs.some((l) => l.event === "WELCOME_SMS_SKIPPED" && l.reason === "no_from_number"));
  // Replay of the same token: single-use gate.
  const again = await run(req("POST /v1/onboarding/complete", { token, ...PROFILE }));
  assert.equal(again.statusCode, 409);
});
test("complete: a token signed with another key → 401 and no Cognito user", async () => {
  setup(); provisioned();
  const forged = signToken({ t: TEAM, exp: Math.floor(Date.now() / 1000) + 600 }, "not-our-key");
  const r = await run(req("POST /v1/onboarding/complete", { token: forged, ...PROFILE }));
  assert.equal(r.statusCode, 401); assert.equal(fake.cognito.length, 0);
});
test("complete: weak password → 400 weak_password before any Cognito call", async () => {
  setup();
  const token = await startToken();
  const r = await run(req("POST /v1/onboarding/complete", { token, ...PROFILE, password: "short" }));
  assert.equal(r.statusCode, 400); assert.equal(r.json.error, "weak_password"); assert.equal(fake.cognito.length, 0);
});
