/**
 * Dashboard handler, trial billing side effects (2026-10-19 policy; the pure
 * decisions are in billing_trial.test.mjs). Runs the real dashboard/index.mjs
 * against the in-memory AWS + Twilio fakes and a fetch stub for Stripe/Resend.
 *
 *   - registration_poll tick: the billing reminder pass (nudge after 2 days
 *     unfiled, charge reminder 7 days ahead, expiry → paid), idempotent through
 *     the METADATA stamps, mail failures left unstamped, simulated tenants quiet.
 *   - simulated registration submit (goes live at once): Stripe trial_end moved
 *     to now + 7 days, METADATA → trial, marker removed; a Stripe failure leaves
 *     METADATA provisional and the registration still succeeds.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow } from "./_helpers/fake_aws_sdk.mjs";
import { resetTwilio, twilioFake } from "./_helpers/fake_twilio.mjs";
import { DAY_MS, TRIAL_DAYS, BILLING_PROVISIONAL_GSI_PK } from "../lambda_src/dashboard/billing_trial.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME      = "leadpulse-test-master";
process.env.TENANT_ROLE_ARN = "arn:aws:iam::000000000000:role/test-tenant";
process.env.SECRET_STRIPE   = "leadpulse/test/stripe";
process.env.SECRET_TWILIO   = "leadpulse/test/twilio";
process.env.SECRET_JWT      = "leadpulse/test/jwt";
process.env.SECRET_RESEND   = "leadpulse/test/resend";
process.env.APP_BASE_URL    = "https://app.test.invalid";
process.env.ENVIRONMENT     = "dev";

const { handler } = await import("../lambda_src/dashboard/index.mjs");
const TABLE = process.env.TABLE_NAME;

// fetch stub: records Stripe + Resend calls; per-test failure switches.
const net = { stripe: [], resend: [], stripeFail: false, resendFail: false, other: [] };
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://api.stripe.com/v1/subscriptions/")) {
    net.stripe.push({ url: u, body: Object.fromEntries(new URLSearchParams(init.body ?? "")), auth: init.headers?.Authorization ?? null });
    if (net.stripeFail) return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "No such subscription" } }) };
    return { ok: true, status: 200, json: async () => ({}) };
  }
  if (u === "https://api.resend.com/emails") {
    net.resend.push({ auth: init.headers?.authorization ?? null, payload: JSON.parse(init.body) });
    if (net.resendFail) return { ok: false, status: 500, json: async () => ({ message: "resend down" }) };
    return { ok: true, status: 200, json: async () => ({ id: `mail_${net.resend.length}` }) };
  }
  net.other.push(u);
  throw new Error(`unexpected fetch ${u}`);
};

const NOW = Date.now();
let seq = 0;
function setup() {
  resetFake(); resetTwilio();
  net.stripe = []; net.resend = []; net.other = []; net.stripeFail = false; net.resendFail = false;
  fake.secrets.set(process.env.SECRET_STRIPE, { secret_key: "sk_test_x", webhook_signing_secret: "whsec" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret", primary_profile_sid: "BUprimary", messaging_service_sid: "MGshared" });
}
/** A provisional tenant as stripe_webhook writes it: created `ageDays` ago, trial ends `trialInDays` from now. */
function provisionalTeam({ ageDays, trialInDays, over = {} } = {}) {
  const teamId = `TEAM-bill${String(++seq).padStart(4, "0")}`;
  const created = NOW - ageDays * DAY_MS;
  const item = {
    PK: `TEAM#${teamId}`, SK: "METADATA", team_id: teamId, plan: "team", subscription_status: "trialing",
    stripe_customer_id: "cus_x", stripe_subscription_id: `sub_${teamId}`, broker_email: `${teamId}@example.com`, broker_name: "Pat Broker",
    created_at: created, billing_phase: "provisional", trial_end: NOW + trialInDays * DAY_MS,
    gsi1pk: BILLING_PROVISIONAL_GSI_PK, gsi1sk: new Date(created).toISOString(), ...over,
  };
  seed(TABLE, item);
  return teamId;
}
const quiet = async (fn) => { const q = mock.method(console, "log", () => {}); const e = mock.method(console, "error", () => {}); try { return await fn(); } finally { q.mock.restore(); e.mock.restore(); } };
const poll = () => quiet(() => handler({ action: "registration_poll" }));
const meta = (teamId) => getRow(TABLE, `TEAM#${teamId}`, "METADATA");

// ── reminder pass ─────────────────────────────────────────────────────────────
test("poll with no provisional tenants: billing pass reports zeros and sends nothing", async () => {
  setup();
  const r = await poll();
  assert.deepEqual(r.billing, { provisional: 0, mailed: 0, expired: 0, failed: 0 });
  assert.equal(net.resend.length, 0); assert.equal(net.stripe.length, 0);
});
test("day 3, no registration filed: ONE nudge e-mail from the corporate address, stamped, not re-sent on the next tick", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17 });
  const r = await poll();
  assert.equal(r.billing.mailed, 1, JSON.stringify(r.billing));
  assert.equal(net.resend.length, 1);
  const m = net.resend[0];
  assert.equal(m.auth, "Bearer re_test");
  assert.deepEqual(m.payload.to, [`${teamId}@example.com`]);
  assert.equal(m.payload.from, "AppointmentTurn <support@appointmentturn.com>");
  assert.match(m.payload.subject, /free trial starts when your texting registration is approved/);
  assert.match(m.payload.text, /\$497 on/); assert.match(m.payload.text, /then \$497 monthly/); assert.match(m.payload.text, /cancel any time/i);
  assert.match(m.payload.text, /https:\/\/app\.test\.invalid\/dashboard/);
  const row = meta(teamId);
  assert.ok(Number.isFinite(row.reminder_unfiled_at)); assert.equal(row.billing_phase, "provisional"); assert.equal(row.gsi1pk, BILLING_PROVISIONAL_GSI_PK, "still provisional, still in the partition");
  const r2 = await poll();
  assert.equal(r2.billing.mailed, 0); assert.equal(net.resend.length, 1, "idempotent: stamped, not re-sent");
});
test("day 1 unfiled: too early for the nudge, nothing sent", async () => {
  setup();
  provisionalTeam({ ageDays: 1, trialInDays: 19 });
  const r = await poll();
  assert.equal(r.billing.mailed, 0); assert.equal(net.resend.length, 0);
});
test("registration filed (in_review) on day 3: no nudge", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17 });
  seed(TABLE, { PK: `TEAM#${teamId}`, SK: "REGISTRATION", team_id: teamId, status: "in_review" });
  const r = await poll();
  assert.equal(r.billing.mailed, 0); assert.equal(net.resend.length, 0);
});
test("7 days before the charge: the charge reminder names amount and date, stamped for that trial_end; a moved trial_end re-arms it", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 13, trialInDays: 7, over: { reminder_unfiled_at: NOW - 10 * DAY_MS } });
  const r = await poll();
  assert.equal(r.billing.mailed, 1);
  const m = net.resend[0];
  assert.match(m.payload.subject, /^Reminder: \$497 will be charged on /);
  assert.match(m.payload.text, /every month on that date/);
  const row = meta(teamId);
  assert.equal(row.reminder_charge_for, row.trial_end);
  assert.equal((await poll()).billing.mailed, 0, "same trial_end: not re-sent");
  // the trial end moves (e.g. a late submit): the reminder is due again for the new date
  seed(TABLE, { ...row, trial_end: NOW + 6 * DAY_MS });
  assert.equal((await poll()).billing.mailed, 1); assert.equal(net.resend.length, 2);
});
test("provisional period over: tenant marked paid and dropped from the partition, no mail, nothing to Stripe (Stripe ran the charge)", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 21, trialInDays: -1 });
  const r = await poll();
  assert.deepEqual(r.billing, { provisional: 1, mailed: 0, expired: 1, failed: 0 });
  const row = meta(teamId);
  assert.equal(row.billing_phase, "paid"); assert.equal(row.gsi1pk, undefined); assert.equal(row.gsi1sk, undefined);
  assert.equal(net.resend.length, 0); assert.equal(net.stripe.length, 0);
  assert.equal((await poll()).billing.provisional, 0, "gone from the next tick");
});
test("Resend failure: nothing stamped, retried on the next tick; a tenant without an e-mail is skipped without failing the pass", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17 });
  const noMail = provisionalTeam({ ageDays: 3, trialInDays: 17, over: { broker_email: undefined } });
  net.resendFail = true;
  const r = await poll();
  assert.equal(r.billing.mailed, 0); assert.equal(r.billing.failed, 0);
  assert.equal(meta(teamId).reminder_unfiled_at, undefined, "unstamped");
  assert.equal(meta(noMail).reminder_unfiled_at, undefined);
  net.resendFail = false;
  assert.equal((await poll()).billing.mailed, 1, "retried once Resend is back");
});
test("simulated and e2e tenants never get billing mail", async () => {
  setup();
  provisionalTeam({ ageDays: 3, trialInDays: 5, over: { simulated: true } });
  provisionalTeam({ ageDays: 3, trialInDays: 5, over: { e2e: true, simulated: true } });
  const r = await poll();
  assert.equal(r.billing.provisional, 2); assert.equal(r.billing.mailed, 0); assert.equal(net.resend.length, 0);
});
test("a non-provisional row still carrying the marker is ignored (defensive), and a broken tenant does not stop the pass", async () => {
  setup();
  provisionalTeam({ ageDays: 3, trialInDays: 17, over: { billing_phase: "trial" } });
  const good = provisionalTeam({ ageDays: 3, trialInDays: 17 });
  fake.failNext = { command: "GetCommand", when: (i) => i.Key.PK !== `TEAM#${good}` && i.Key.SK === "METADATA" };
  const r = await poll();
  assert.equal(r.billing.failed, 1); assert.equal(r.billing.mailed, 1);
  assert.ok(Number.isFinite(meta(good).reminder_unfiled_at));
});

// ── registration approval starts the trial ────────────────────────────────────
const GOOD = {
  business_name: "Shadow Creek Realty Group LLC", business_type: "llc", ein: "84-1234567",
  website_url: "https://shadowcreekrealty.com", license_number: "TREC 9001234",
  street: "1189 Shadow Creek Blvd", city: "Buda", state: "tx", postal_code: "78610",
  rep_first_name: "Karoly", rep_last_name: "Brown-Martinez", rep_email: "Karoly@ShadowCreekRealty.com", rep_phone: "(512) 555-0142",
  rep_title: "Broker / Owner", rep_job_position: "CEO",
  consent_attested: true, no_purchased_lists: true, terms_accepted: true, signature_name: "karoly  brown-martinez",
};
const submit = (teamId) => quiet(() => handler({
  requestContext: { routeKey: "POST /v1/team/registration", http: { sourceIp: "203.0.113.9" }, authorizer: { lambda: { team_id: teamId, role: "broker", sub: "u1", email: `${teamId}@example.com` } } },
  headers: { "user-agent": "UA" }, body: JSON.stringify({ action: "submit", fields: GOOD }),
}));

test("simulated tenant goes live on submit: Stripe trial_end moved to now + 7 days, METADATA → trial with the same date, marker removed, no Twilio", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17, over: { simulated: true } });
  const before = Date.now();
  const r = await submit(teamId);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(JSON.parse(r.body).simulated, true);
  assert.equal(net.stripe.length, 1);
  assert.equal(net.stripe[0].url, `https://api.stripe.com/v1/subscriptions/sub_${teamId}`);
  assert.equal(net.stripe[0].auth, "Bearer sk_test_x");
  assert.equal(net.stripe[0].body.proration_behavior, "none");
  const te = Number(net.stripe[0].body.trial_end) * 1000;
  assert.ok(te >= before + TRIAL_DAYS * DAY_MS - 1000 && te <= Date.now() + TRIAL_DAYS * DAY_MS + 1000, `trial_end ${te} is now + 7d`);
  const row = meta(teamId);
  assert.equal(row.billing_phase, "trial"); assert.equal(row.a2p_status, "live");
  assert.ok(Math.abs(row.trial_end - te) < 1000, "METADATA mirrors the Stripe date (ms vs s rounding)");
  assert.equal(row.gsi1pk, undefined, "left the provisional partition");
  assert.equal(twilioFake.constructed.length, 0);
  assert.equal((await poll()).billing.provisional, 0);
});
test("Stripe rejects the trial move: registration still goes live, METADATA stays provisional (reminder pass keeps the tenant), error logged", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17, over: { simulated: true } });
  net.stripeFail = true;
  const logs = [];
  const q = mock.method(console, "log", (s) => { try { logs.push(JSON.parse(s)); } catch {} });
  let r; try { r = await handler({ requestContext: { routeKey: "POST /v1/team/registration", http: {}, authorizer: { lambda: { team_id: teamId, role: "broker", sub: "u1", email: "x@example.com" } } }, headers: {}, body: JSON.stringify({ action: "submit", fields: GOOD }) }); } finally { q.mock.restore(); }
  assert.equal(r.statusCode, 200, r.body);
  const row = meta(teamId);
  assert.equal(row.billing_phase, "provisional"); assert.equal(row.gsi1pk, BILLING_PROVISIONAL_GSI_PK); assert.equal(row.a2p_status, "live");
  assert.ok(logs.some((l) => l.event === "BILLING_TRIAL_STRIPE_FAILED" && l.status === 400), "failure logged with the Stripe status");
  assert.ok(!logs.some((l) => l.event === "BILLING_TRIAL_TRANSITION"));
});
test("no stripe_subscription_id (legacy / SIM sibling tenant): no Stripe call, METADATA untouched, registration succeeds", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17, over: { simulated: true, stripe_subscription_id: undefined } });
  const r = await submit(teamId);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(net.stripe.length, 0);
  assert.equal(meta(teamId).billing_phase, "provisional");
});
test("already charged before approval (trial_end in the past, still flagged provisional): marked paid, no new trial, no Stripe call", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 25, trialInDays: -5, over: { simulated: true } });
  const r = await submit(teamId);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(net.stripe.length, 0);
  const row = meta(teamId);
  assert.equal(row.billing_phase, "paid"); assert.equal(row.gsi1pk, undefined);
  assert.equal(row.trial_end, NOW - 5 * DAY_MS, "the old date is kept as the record of the first charge");
});
test("tenant with no billing_phase at all (pre-2026-10-19 row): approval touches neither Stripe nor billing fields", async () => {
  setup();
  const teamId = provisionalTeam({ ageDays: 3, trialInDays: 17, over: { simulated: true, billing_phase: undefined, trial_end: undefined, gsi1pk: undefined, gsi1sk: undefined } });
  const r = await submit(teamId);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(net.stripe.length, 0);
  const row = meta(teamId);
  assert.equal(row.billing_phase, undefined); assert.equal(row.trial_end, undefined);
});
