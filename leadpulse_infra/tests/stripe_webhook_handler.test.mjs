/**
 * Stripe webhook Lambda — handler-level billing-state tests.
 *
 * Runs the REAL lambda_src/stripe_webhook/index.mjs against the in-memory
 * AWS / Twilio fakes (tests/_helpers) with Stripe-signed fixtures. Covers the
 * pilot billing path end to end at the webhook boundary:
 *   checkout.session.completed → tenant provisioned (status "active", number
 *   bought and attached) → customer.subscription.* keep subscription_status
 *   in step with Stripe (trialing stored as "active") → duplicate, stale and
 *   out-of-order deliveries cannot corrupt the tenant → failures return 5xx so
 *   Stripe retries instead of a paid customer losing their tenant.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, getRow, rows } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";
import { signStripePayload } from "../lambda_src/stripe_webhook/verify.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.SECRET_STRIPE  = "leadpulse/test/stripe";
process.env.SECRET_TWILIO  = "leadpulse/test/twilio";
process.env.SECRET_JWT     = "leadpulse/test/jwt";
process.env.SECRET_RESEND  = "leadpulse/test/resend";
process.env.SECRET_COGNITO = "leadpulse/test/cognito";
process.env.APP_BASE_URL   = "https://app.test.invalid";
process.env.TWILIO_INBOUND_WEBHOOK_URL = "https://api.test.invalid/v1/webhook/twilio";

const { handler } = await import("../lambda_src/stripe_webhook/index.mjs");

const TABLE   = process.env.TABLE_NAME;
const WHSEC   = "whsec_handler_test";
const TEAM    = "TEAM-bbbbbbbbbbbbbbbbbbbbbbbb";
const META    = () => getRow(TABLE, `TEAM#${TEAM}`, "METADATA");
let evSeq = 0;

globalThis.fetch = async (url) => {
  if (String(url).includes("resend")) return { ok: true, status: 200, json: async () => ({ id: "mail" }) };
  throw new Error(`unexpected fetch ${url}`);
};

function setup() {
  resetFake(); resetTwilio(); evSeq = 0;
  fake.secrets.set(process.env.SECRET_STRIPE, { webhook_signing_secret: WHSEC });
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret", messaging_service_sid: "MGshared" });
  fake.secrets.set(process.env.SECRET_JWT, { private_key: "jwt-secret" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
}

/** A signed API Gateway event for one Stripe event. `created` is epoch seconds. */
function stripeEvent(type, object, { created = 1_760_000_000, id = null, secret = WHSEC } = {}) {
  const payload = JSON.stringify({ id: id ?? `evt_${type}_${++evSeq}`, type, created, data: { object } });
  return { body: payload, headers: { "stripe-signature": signStripePayload(payload, secret) } };
}
const checkoutSession = (over = {}) => ({
  id: "cs_test_1", object: "checkout.session", mode: "subscription", payment_status: "paid", // Team plan: no trial, first $497 charged at checkout
  customer: "cus_1", subscription: "sub_1", customer_details: { email: "broker@example.com", name: "Pat Broker" },
  metadata: { team_id: TEAM, plan: "team" }, ...over,
});
const subscription = (status, over = {}) => ({ id: "sub_1", object: "subscription", status, metadata: { team_id: TEAM, plan: "team", max_agents: "10" }, ...over });
// Invoice objects carry their OWN metadata (empty unless set by the operator);
// the subscription's metadata is under parent.subscription_details, which the
// handler does not read. This mirrors Stripe's Invoice object.
const invoice = () => ({ id: "in_1", object: "invoice", status: "open", metadata: {}, parent: { type: "subscription_details", subscription_details: { subscription: "sub_1", metadata: { team_id: TEAM } } } });

async function run(ev) {
  const quiet = mock.method(console, "log", () => {});
  const quietErr = mock.method(console, "error", () => {});
  try { return await handler(ev); }
  finally {
    run.lastLogs = quiet.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: String(c.arguments[0]) }; } });
    quiet.mock.restore(); quietErr.mock.restore();
  }
}

// ── provisioning ──────────────────────────────────────────────────────────────
test("checkout.session.completed (Team, paid at checkout) provisions the tenant as a live 'active' team", async () => {
  setup();
  const r = await run(stripeEvent("checkout.session.completed", checkoutSession()));
  assert.equal(r.statusCode, 200); assert.equal(r.body, "provisioned");
  const m = META();
  assert.equal(m.subscription_status, "active", "the stored vocabulary has one live state; Stripe 'trialing' is live");
  assert.equal(m.plan, "team"); assert.equal(m.max_agents, 10);
  assert.equal(m.onboarding_complete, false, "onboarding gate set (cleared by /v1/onboarding/complete)");
  assert.equal(m.team_id, TEAM); assert.equal(m.stripe_subscription_id, "sub_1");
  assert.equal(m.twilio_number, "+15125550100", "a number was bought and stored (twilio-number-index resolves inbound replies)");
  assert.equal(twilioFake.attached.length, 1, "the number is attached to the shared messaging service (its registered campaign)");
  assert.ok(getRow(TABLE, `TEAM#${TEAM}`, "QUEUE#ROUND_ROBIN"));
  assert.ok(getRow(TABLE, "STRIPEEVT#evt_checkout.session.completed_1", "EVENT"), "event id recorded for dedup");
});

test("replayed checkout.session.completed is acknowledged as a duplicate: no second number, no second tenant", async () => {
  setup();
  const ev = stripeEvent("checkout.session.completed", checkoutSession());
  await run(ev);
  const r = await run(ev);
  assert.equal(r.body, "duplicate");
  assert.equal(twilioFake.purchased.length, 1);
});

test("a second checkout event with a NEW event id for the same team is idempotent (conditional puts)", async () => {
  setup();
  await run(stripeEvent("checkout.session.completed", checkoutSession()));
  const r = await run(stripeEvent("checkout.session.completed", checkoutSession()));
  assert.equal(r.statusCode, 200);
  assert.equal(META().subscription_status, "active");
  assert.equal(rows(TABLE, (x) => x.PK === `TEAM#${TEAM}`).length, 2, "METADATA + QUEUE only");
});

test("provisioning write failure → 5xx so Stripe retries; the retry provisions", async () => {
  setup();
  fake.failNext = { command: "PutCommand", error: Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }) };
  const ev = stripeEvent("checkout.session.completed", checkoutSession());
  const r1 = await run(ev);
  assert.equal(r1.statusCode, 500);
  assert.equal(META(), null);
  assert.equal(getRow(TABLE, `STRIPEEVT#${JSON.parse(ev.body).id}`, "EVENT"), null, "not marked processed");
  const r2 = await run(ev);
  assert.equal(r2.body, "provisioned");
  assert.equal(META().subscription_status, "active");
});

test("checkout without team_id metadata is acknowledged and provisions nothing", async () => {
  setup();
  const r = await run(stripeEvent("checkout.session.completed", checkoutSession({ metadata: {} })));
  assert.equal(r.statusCode, 200);
  assert.equal(rows(TABLE, (x) => x.SK === "METADATA").length, 0);
});

// ── lifecycle mapping ─────────────────────────────────────────────────────────
async function provisioned() {
  setup();
  await run(stripeEvent("checkout.session.completed", checkoutSession(), { created: 1_760_000_000 }));
}

test("customer.subscription.created with status trialing keeps the tenant live and records the event time", async () => {
  await provisioned();
  const r = await run(stripeEvent("customer.subscription.created", subscription("trialing"), { created: 1_760_000_001 }));
  assert.equal(r.body, "ok");
  assert.equal(META().subscription_status, "active");
  assert.equal(META().stripe_event_created, 1_760_000_001);
});

test("trial end: updated(active) after a paid first invoice stays active; updated(past_due) blocks; updated(active) again restores", async () => {
  await provisioned();
  await run(stripeEvent("customer.subscription.updated", subscription("active"),   { created: 1_760_600_000 }));
  assert.equal(META().subscription_status, "active");
  await run(stripeEvent("customer.subscription.updated", subscription("past_due"), { created: 1_763_200_000 }));
  assert.equal(META().subscription_status, "past_due");
  await run(stripeEvent("customer.subscription.updated", subscription("active"),   { created: 1_763_300_000 }));
  assert.equal(META().subscription_status, "active");
});

test("invoice.payment_failed carries no team_id on the invoice object → acknowledged, status untouched (past_due arrives via subscription.updated)", async () => {
  await provisioned();
  const r = await run(stripeEvent("invoice.payment_failed", invoice(), { created: 1_763_200_000 }));
  assert.equal(r.statusCode, 200); assert.equal(r.body, "no team_id");
  assert.equal(META().subscription_status, "active");
  assert.equal(run.lastLogs.some((l) => l.event === "WEBHOOK_NO_TEAM_ID"), true);
});

test("unpaid → past_due; deleted → canceled; incomplete_expired → canceled", async () => {
  await provisioned();
  await run(stripeEvent("customer.subscription.updated", subscription("unpaid"), { created: 1_763_200_000 }));
  assert.equal(META().subscription_status, "past_due");
  await run(stripeEvent("customer.subscription.deleted", subscription("canceled"), { created: 1_763_300_000 }));
  assert.equal(META().subscription_status, "canceled");
  await provisioned();
  await run(stripeEvent("customer.subscription.updated", subscription("incomplete_expired"), { created: 1_763_200_000 }));
  assert.equal(META().subscription_status, "canceled");
});

test("paused (trial ended without a card) blocks sends like past_due; incomplete is unhandled and leaves the stored status alone", async () => {
  await provisioned();
  const r1 = await run(stripeEvent("customer.subscription.updated", subscription("incomplete"), { created: 1_763_200_000 }));
  assert.equal(r1.body, "unhandled");
  assert.equal(META().subscription_status, "active");
  const r2 = await run(stripeEvent("customer.subscription.updated", subscription("paused"), { created: 1_763_200_001 }));
  assert.equal(r2.body, "ok");
  assert.equal(META().subscription_status, "past_due");
  await run(stripeEvent("customer.subscription.updated", subscription("active"), { created: 1_763_200_002 })); // resumed with a card
  assert.equal(META().subscription_status, "active");
});

// ── duplicate, stale and out-of-order deliveries ──────────────────────────────
test("duplicate delivery of a lifecycle event is a no-op", async () => {
  await provisioned();
  const ev = stripeEvent("customer.subscription.updated", subscription("past_due"), { created: 1_763_200_000 });
  await run(ev);
  await run(stripeEvent("customer.subscription.updated", subscription("active"), { created: 1_763_300_000 }));
  const r = await run(ev);
  assert.equal(r.body, "duplicate");
  assert.equal(META().subscription_status, "active", "the replayed past_due did not overwrite the newer active");
});

test("a stale event (older created) cannot resurrect a canceled tenant", async () => {
  await provisioned();
  await run(stripeEvent("customer.subscription.deleted", subscription("canceled"), { created: 1_763_300_000 }));
  const r = await run(stripeEvent("customer.subscription.updated", subscription("active"), { created: 1_763_200_000 }));
  assert.equal(r.body, "stale");
  assert.equal(META().subscription_status, "canceled");
});

test("same-second events (Stripe 'created' has 1 s resolution): both apply, last writer wins — ordering inside one second is not guaranteed", async () => {
  await provisioned();
  await run(stripeEvent("customer.subscription.updated", subscription("past_due"), { created: 1_763_200_000 }));
  await run(stripeEvent("customer.subscription.updated", subscription("active"),   { created: 1_763_200_000 }));
  assert.equal(META().subscription_status, "active");
});

test("out of order: subscription.created delivered BEFORE checkout.session.completed does not create a stub tenant; 5xx → retried after provisioning", async () => {
  setup();
  const created = stripeEvent("customer.subscription.created", subscription("trialing"), { created: 1_760_000_000 });
  const r1 = await run(created);
  assert.equal(r1.statusCode, 500, "retry later");
  assert.equal(META(), null, "no stub METADATA row");
  assert.equal(run.lastLogs.some((l) => l.event === "SUBSCRIPTION_EVENT_TENANT_MISSING"), true);

  const r2 = await run(stripeEvent("checkout.session.completed", checkoutSession(), { created: 1_760_000_000 }));
  assert.equal(r2.body, "provisioned");
  const m = META();
  assert.equal(m.plan, "team"); assert.equal(m.max_agents, 10); assert.equal(m.onboarding_complete, false);

  const r3 = await run(created);
  assert.equal(r3.body, "ok");
  assert.equal(META().subscription_status, "active");
  assert.equal(META().plan, "team", "full provisioning survived the retried lifecycle event");
});

test("a lifecycle event for a team that was never provisioned never creates a row", async () => {
  setup();
  const r = await run(stripeEvent("customer.subscription.updated", subscription("active", { metadata: { team_id: "TEAM-never" } })));
  assert.equal(r.statusCode, 500);
  assert.equal(getRow(TABLE, "TEAM#TEAM-never", "METADATA"), null);
});

// ── boundary failures ─────────────────────────────────────────────────────────
test("wrong signature → 400 and nothing processed", async () => {
  setup();
  const bad = stripeEvent("checkout.session.completed", checkoutSession(), { secret: "whsec_wrong" });
  assert.equal((await run(bad)).statusCode, 400);
  assert.equal(META(), null);
  assert.equal(twilioFake.purchased.length, 0);
});

test("Twilio unavailable at checkout: tenant still provisioned (number provisioning is non-fatal, logged)", async () => {
  setup();
  twilioFake.available = [];
  const r = await run(stripeEvent("checkout.session.completed", checkoutSession()));
  assert.equal(r.body, "provisioned");
  assert.equal(META().twilio_number, undefined, "no number → ai/escalation sends fail until an operator attaches one");
  assert.ok(run.lastLogs.some((l) => l.event === "TWILIO_NO_NUMBER_AVAILABLE"));
});

// ── Payment gate: provision only on a verified initial payment ────────────────
test("Team session completed WITHOUT a charge (no_payment_required / unpaid) provisions nothing: no tenant, no number, no welcome mail", async () => {
  for (const payment_status of ["no_payment_required", "unpaid"]) {
    setup();
    const r = await run(stripeEvent("checkout.session.completed", checkoutSession({ payment_status })));
    assert.equal(r.statusCode, 200, payment_status); assert.equal(r.body, "not paid", payment_status);
    assert.equal(META(), null, `${payment_status}: tenant row must not exist`);
    assert.equal(twilioFake.purchased.length, 0, `${payment_status}: no number bought`);
    assert.ok(run.lastLogs.some((l) => l.event === "CHECKOUT_NOT_PAID" && l.payment_status === payment_status), `${payment_status}: logged`);
  }
});
test("a trial plan (Solo) completes as no_payment_required with the card on file and still provisions", async () => {
  setup();
  const r = await run(stripeEvent("checkout.session.completed", checkoutSession({ payment_status: "no_payment_required", metadata: { team_id: TEAM, plan: "solo" } })));
  assert.equal(r.body, "provisioned");
  assert.equal(META()?.subscription_status, "active");
});
test("a forged 'paid' cannot come from the browser: an unsigned event is rejected before any provisioning", async () => {
  setup();
  const payload = JSON.stringify({ id: "evt_forged", type: "checkout.session.completed", created: 1_760_000_000, data: { object: checkoutSession() } });
  const r = await run({ body: payload, headers: { "stripe-signature": "t=1,v1=deadbeef" } });
  assert.equal(r.statusCode, 400);
  assert.equal(META(), null);
});
