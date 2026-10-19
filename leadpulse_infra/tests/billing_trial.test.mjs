/**
 * Trial billing policy (2026-10-19): pure decisions in dashboard/billing_trial.mjs,
 * the constants mirrored in checkout/trial.mjs and stripe_webhook/verify.mjs,
 * and the DynamoDB params applied through the fake's expression grammar.
 * Negative cases first (coverage rule): missing values, wrong phase, expired
 * trials, unknown kinds, unknown plans.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DAY_MS, TRIAL_DAYS, PROVISIONAL_TRIAL_DAYS, SUBMIT_EXTENSION_DAYS, REMINDER_LEAD_DAYS, NUDGE_AFTER_DAYS, BILLING_PROVISIONAL_GSI_PK, PHASES, PLAN_PRICES_USD,
  isTrialing, trialEndOnSubmit, trialEndOnLive, provisionalExpired, stripeTrialEndForm, billingUpdateParams, registrationFiled, remindersDue, reminderStampParams,
  formatChargeDate, priceLabel, billingMail, trialStartedSentence,
} from "../lambda_src/dashboard/billing_trial.mjs";
import * as checkoutTrial from "../lambda_src/checkout/trial.mjs";
import * as verify from "../lambda_src/stripe_webhook/verify.mjs";
import { EXPECTED_AMOUNTS } from "../lambda_src/checkout/pricing.mjs";
import { applyUpdate, evalCondition } from "./_helpers/fake_aws_sdk.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const NOW = Date.UTC(2026, 9, 19, 12, 0, 0); // 2026-10-19T12:00Z
const T0  = NOW - 3 * DAY_MS;                 // purchased 3 days ago
const prov = (over = {}) => ({ PK: "TEAM#t1", SK: "METADATA", team_id: "t1", plan: "team", billing_phase: "provisional", trial_end: T0 + PROVISIONAL_TRIAL_DAYS * DAY_MS, created_at: T0, stripe_subscription_id: "sub_1", broker_email: "pat@example.com", broker_name: "Pat Broker", ...over });

// ── constants: one policy, three zips ─────────────────────────────────────────
test("trial constants are identical across checkout, stripe_webhook and dashboard copies", () => {
  assert.equal(TRIAL_DAYS, 7); assert.equal(PROVISIONAL_TRIAL_DAYS, 20); assert.equal(SUBMIT_EXTENSION_DAYS, 14);
  assert.equal(checkoutTrial.TRIAL_DAYS, TRIAL_DAYS);
  assert.equal(checkoutTrial.PROVISIONAL_TRIAL_DAYS, PROVISIONAL_TRIAL_DAYS);
  assert.equal(checkoutTrial.SUBMIT_EXTENSION_DAYS, SUBMIT_EXTENSION_DAYS);
  assert.equal(verify.PROVISIONAL_TRIAL_DAYS, PROVISIONAL_TRIAL_DAYS);
  assert.equal(verify.BILLING_PROVISIONAL_GSI_PK, BILLING_PROVISIONAL_GSI_PK);
  assert.deepEqual([...checkoutTrial.NO_TRIAL_PLANS], []); assert.deepEqual([...verify.NO_TRIAL_PLANS], []);
  assert.ok(SUBMIT_EXTENSION_DAYS >= TRIAL_DAYS + 7, "extension must cover the longest carrier review (7 d) plus the trial");
  assert.ok(REMINDER_LEAD_DAYS >= 7, "card-network rule: reminder at least 7 days before a trial ends");
  assert.equal(NUDGE_AFTER_DAYS, 2);
});
test("every plan gets the provisional trial at checkout; prices in the mails match the public list", () => {
  for (const plan of ["solo", "team", "brokerage", "TEAM", undefined]) assert.equal(checkoutTrial.trialDaysFor(plan), PROVISIONAL_TRIAL_DAYS, String(plan));
  assert.equal(PLAN_PRICES_USD.team * 100, EXPECTED_AMOUNTS.team, "Team price validated at checkout must equal the mailed price");
  assert.deepEqual(PLAN_PRICES_USD, { solo: 149, team: 497, brokerage: 1497 });
});
test("the webhook's payment gate accepts no_payment_required for every plan and still refuses unpaid", () => {
  for (const plan of ["solo", "team", "brokerage"]) {
    assert.equal(verify.paymentVerified({ payment_status: "no_payment_required", metadata: { plan } }), true, plan);
    assert.equal(verify.paymentVerified({ payment_status: "paid", metadata: { plan } }), true, plan);
    assert.equal(verify.paymentVerified({ payment_status: "unpaid", metadata: { plan } }), false, plan);
  }
  assert.equal(verify.paymentVerified(null), false); assert.equal(verify.paymentVerified({}), false);
});
test("provisioned tenant carries the provisional phase, a trial_end 20 days out and the index marker", () => {
  const item = verify.buildTenantMetadataItem({ metadata: { team_id: "t1", plan: "team" }, customer: "cus", subscription: "sub" }, NOW);
  assert.equal(item.billing_phase, "provisional");
  assert.equal(item.trial_end, NOW + PROVISIONAL_TRIAL_DAYS * DAY_MS);
  assert.equal(item.gsi1pk, BILLING_PROVISIONAL_GSI_PK);
  assert.equal(item.gsi1sk, new Date(NOW).toISOString());
});
test("lifecycle update params carry Stripe's trial_end (seconds → ms) only when present and numeric", () => {
  const base = { tableName: "tbl", teamId: "t1", status: "active", eventCreatedS: 1, nowMs: 5 };
  const p = verify.subscriptionStatusUpdateParams({ ...base, trialEndS: 1_800_000_000 });
  assert.match(p.UpdateExpression, /trial_end = :te$/); assert.equal(p.ExpressionAttributeValues[":te"], 1_800_000_000_000);
  for (const bad of [null, undefined, "", "soon", 0, -5, NaN]) {
    const q = verify.subscriptionStatusUpdateParams({ ...base, trialEndS: bad });
    assert.doesNotMatch(q.UpdateExpression, /trial_end/, String(bad)); assert.equal(":te" in q.ExpressionAttributeValues, false);
  }
});

// ── decisions ─────────────────────────────────────────────────────────────────
test("isTrialing: future trial_end only; missing, null, junk and past values are not trialing", () => {
  assert.equal(isTrialing(prov(), NOW), true);
  assert.equal(isTrialing(prov({ trial_end: NOW }), NOW), false);
  assert.equal(isTrialing(prov({ trial_end: NOW - 1 }), NOW), false);
  for (const v of [undefined, null, "", "soon", NaN]) assert.equal(isTrialing(prov({ trial_end: v }), NOW), false, String(v));
  assert.equal(isTrialing(null, NOW), false); assert.equal(isTrialing(undefined, NOW), false);
});
test("trialEndOnSubmit: extends to now+14d inside the provisional period; no-ops otherwise", () => {
  // submitted on day 3: now+14 = day 17 is before the provisional end (day 20) → the provisional end already covers review + trial
  assert.deepEqual(trialEndOnSubmit(prov(), NOW), { update: false, reason: "later_already" });
  // submitted on day 18: now+14 = day 32 beats day 20 → extended, nobody is charged on day 20 while the carriers review
  const day18 = T0 + 18 * DAY_MS;
  assert.deepEqual(trialEndOnSubmit(prov(), day18), { update: true, trial_end: day18 + SUBMIT_EXTENSION_DAYS * DAY_MS, reason: "extended" });
  // exactly at the boundary (day 6): now+14 = day 20 = provisional end → no change
  assert.equal(trialEndOnSubmit(prov(), T0 + 6 * DAY_MS).reason, "later_already");
  assert.equal(trialEndOnSubmit(prov(), T0 + 6 * DAY_MS + 1).update, true);
  // already charged (day 21) → never re-opens a trial
  assert.deepEqual(trialEndOnSubmit(prov(), T0 + 21 * DAY_MS), { update: false, reason: "already_charged" });
  for (const phase of ["trial", "paid", null, undefined, "weird"]) assert.equal(trialEndOnSubmit(prov({ billing_phase: phase }), NOW).reason, "not_provisional", String(phase));
  assert.equal(trialEndOnSubmit(null, NOW).reason, "not_provisional");
  assert.equal(trialEndOnSubmit(prov({ trial_end: undefined }), NOW).reason, "already_charged", "no trial_end = fail closed, never extend blind");
});
test("trialEndOnLive: approval starts the 7-day trial; after the first charge the tenant is just marked paid", () => {
  assert.deepEqual(trialEndOnLive(prov(), NOW), { update: true, trial_end: NOW + TRIAL_DAYS * DAY_MS, phase: "trial", reason: "trial_started" });
  // approval on day 19: trial end moves EARLIER (day 26 → no: day 19 + 7 = day 26 > day 20, later) and on day 2: earlier than day 20
  assert.equal(trialEndOnLive(prov(), T0 - 1 * DAY_MS).trial_end, T0 + 6 * DAY_MS, "trial end can move earlier than the provisional end");
  assert.deepEqual(trialEndOnLive(prov(), T0 + 25 * DAY_MS), { update: false, phase: "paid", reason: "already_charged" });
  for (const phase of ["trial", "paid", null]) assert.equal(trialEndOnLive(prov({ billing_phase: phase }), NOW).reason, "not_provisional", String(phase));
  assert.equal(trialEndOnLive(undefined, NOW).reason, "not_provisional");
});
test("provisionalExpired: provisional + trial_end in the past; never for other phases or missing trial_end", () => {
  assert.equal(provisionalExpired(prov(), T0 + 20 * DAY_MS), true);
  assert.equal(provisionalExpired(prov(), T0 + 20 * DAY_MS - 1), false);
  assert.equal(provisionalExpired(prov({ billing_phase: "trial" }), T0 + 40 * DAY_MS), false);
  assert.equal(provisionalExpired(prov({ trial_end: null }), NOW), false);
  assert.equal(provisionalExpired(null, NOW), false);
});

// ── Stripe + DynamoDB params ───────────────────────────────────────────────────
test("stripeTrialEndForm: epoch seconds, no proration; refuses junk", () => {
  assert.equal(stripeTrialEndForm(1_800_000_000_123), "trial_end=1800000000&proration_behavior=none");
  for (const bad of [0, -1, null, undefined, "x", NaN]) assert.throws(() => stripeTrialEndForm(bad), /trialEndMs/, String(bad));
});
test("billingUpdateParams: leaving provisional removes the index marker; staying keeps it; the condition blocks a second transition", () => {
  const item = prov({ gsi1pk: BILLING_PROVISIONAL_GSI_PK, gsi1sk: "2026" });
  const toTrial = billingUpdateParams({ tableName: "tbl", teamId: "t1", phase: "trial", trialEndMs: NOW + 7 * DAY_MS, nowMs: NOW });
  assert.equal(evalCondition(toTrial.ConditionExpression, item, toTrial.ExpressionAttributeNames, toTrial.ExpressionAttributeValues), true);
  const after = applyUpdate(toTrial.UpdateExpression, structuredClone(item), toTrial.ExpressionAttributeNames, toTrial.ExpressionAttributeValues);
  assert.equal(after.billing_phase, "trial"); assert.equal(after.trial_end, NOW + 7 * DAY_MS); assert.equal(after.updated_at, NOW);
  assert.equal("gsi1pk" in after, false); assert.equal("gsi1sk" in after, false);
  assert.equal(evalCondition(toTrial.ConditionExpression, after, toTrial.ExpressionAttributeNames, toTrial.ExpressionAttributeValues), false, "a replay cannot re-transition");

  const extend = billingUpdateParams({ tableName: "tbl", teamId: "t1", phase: "provisional", trialEndMs: NOW + 14 * DAY_MS, nowMs: NOW });
  const ext = applyUpdate(extend.UpdateExpression, structuredClone(item), extend.ExpressionAttributeNames, extend.ExpressionAttributeValues);
  assert.equal(ext.gsi1pk, BILLING_PROVISIONAL_GSI_PK, "extension keeps the marker"); assert.equal(ext.trial_end, NOW + 14 * DAY_MS);

  const paid = billingUpdateParams({ tableName: "tbl", teamId: "t1", phase: "paid", nowMs: NOW });
  assert.doesNotMatch(paid.UpdateExpression, /trial_end/, "marking paid leaves Stripe's trial_end as stored");
  assert.match(paid.UpdateExpression, /REMOVE gsi1pk, gsi1sk/);
  for (const bad of [{ phase: "nope" }, { tableName: "" }, { teamId: null }]) assert.throws(() => billingUpdateParams({ tableName: "tbl", teamId: "t1", phase: "paid", ...bad }), /required/);
});
test("reminderStampParams: nudge stamps once; charge reminder stamps the trial_end it was sent for; unknown kind throws", () => {
  const n = reminderStampParams({ tableName: "tbl", teamId: "t1", kind: "nudge_unfiled", nowMs: NOW });
  assert.equal(applyUpdate(n.UpdateExpression, {}, n.ExpressionAttributeNames, n.ExpressionAttributeValues).reminder_unfiled_at, NOW);
  const c = reminderStampParams({ tableName: "tbl", teamId: "t1", kind: "charge_ahead", trialEndMs: 123, nowMs: NOW });
  const out = applyUpdate(c.UpdateExpression, {}, c.ExpressionAttributeNames, c.ExpressionAttributeValues);
  assert.equal(out.reminder_charge_for, 123); assert.equal(out.reminder_charge_at, NOW);
  assert.throws(() => reminderStampParams({ tableName: "tbl", teamId: "t1", kind: "charge_ahead" }), /trialEndMs/);
  assert.throws(() => reminderStampParams({ tableName: "tbl", teamId: "t1", kind: "other" }), /unknown reminder kind/);
  assert.throws(() => reminderStampParams({ tableName: "tbl", kind: "nudge_unfiled" }), /required/);
});

// ── reminders ─────────────────────────────────────────────────────────────────
test("registrationFiled: anything past draft counts; null, draft and junk do not", () => {
  for (const st of ["in_review", "live", "rejected", "error", "submitted"]) assert.equal(registrationFiled({ status: st }), true, st);
  for (const r of [null, undefined, {}, { status: "draft" }, { status: "" }, { status: 3 }]) assert.equal(registrationFiled(r), false, JSON.stringify(r));
});
test("remindersDue: nudge on day 2+ while unfiled, once; nothing before day 2; nothing once filed", () => {
  assert.deepEqual(remindersDue({ team: prov(), registration: null, nowMs: T0 + 1 * DAY_MS }), []);
  assert.deepEqual(remindersDue({ team: prov(), registration: null, nowMs: T0 + 2 * DAY_MS }), [{ kind: "nudge_unfiled" }]);
  assert.deepEqual(remindersDue({ team: prov(), registration: { status: "draft" }, nowMs: NOW }), [{ kind: "nudge_unfiled" }], "a saved draft is not a filing");
  assert.deepEqual(remindersDue({ team: prov(), registration: { status: "in_review" }, nowMs: NOW }), []);
  assert.deepEqual(remindersDue({ team: prov({ reminder_unfiled_at: T0 + 2 * DAY_MS }), registration: null, nowMs: NOW }), [], "sent once");
  assert.deepEqual(remindersDue({ team: prov({ created_at: undefined }), registration: null, nowMs: NOW }), [], "no created_at → no nudge (fail closed)");
});
test("remindersDue: charge reminder 7 days before the stored trial end, re-armed when the end moves, never after it", () => {
  const end = T0 + PROVISIONAL_TRIAL_DAYS * DAY_MS;
  const filed = { status: "in_review" };
  assert.deepEqual(remindersDue({ team: prov(), registration: filed, nowMs: end - 7 * DAY_MS - 1 }), []);
  assert.deepEqual(remindersDue({ team: prov(), registration: filed, nowMs: end - 7 * DAY_MS }), [{ kind: "charge_ahead", trial_end: end }]);
  assert.deepEqual(remindersDue({ team: prov({ reminder_charge_for: end }), registration: filed, nowMs: end - 1 }), [], "already sent for this end");
  const moved = end + 10 * DAY_MS;
  assert.deepEqual(remindersDue({ team: prov({ reminder_charge_for: end, trial_end: moved }), registration: filed, nowMs: moved - 6 * DAY_MS }), [{ kind: "charge_ahead", trial_end: moved }], "moved end re-arms");
  assert.deepEqual(remindersDue({ team: prov(), registration: filed, nowMs: end }), [], "trial over: Stripe charged, nothing to remind");
  // unfiled on day 13: both reminders in one tick (nudge was never sent)
  assert.deepEqual(remindersDue({ team: prov(), registration: null, nowMs: end - 7 * DAY_MS }).map((d) => d.kind), ["nudge_unfiled", "charge_ahead"]);
});
test("remindersDue: never for simulated / e2e tenants, other phases, missing team", () => {
  for (const over of [{ simulated: true }, { e2e: true }, { billing_phase: "trial" }, { billing_phase: "paid" }, { billing_phase: undefined }]) {
    assert.deepEqual(remindersDue({ team: prov(over), registration: null, nowMs: NOW }), [], JSON.stringify(over));
  }
  assert.deepEqual(remindersDue({ team: null, nowMs: NOW }), []); assert.deepEqual(remindersDue(), []);
});

// ── mail ──────────────────────────────────────────────────────────────────────
test("formatChargeDate / priceLabel: UTC long date; unknown plan and junk degrade to words, never 'undefined'", () => {
  assert.equal(formatChargeDate(Date.UTC(2026, 10, 8)), "November 8, 2026");
  assert.equal(formatChargeDate(null), "the end of your trial"); assert.equal(formatChargeDate("x"), "the end of your trial");
  assert.equal(priceLabel("team"), "$497"); assert.equal(priceLabel("BROKERAGE"), "$1,497"); assert.equal(priceLabel("solo"), "$149");
  assert.equal(priceLabel("enterprise"), "your plan price"); assert.equal(priceLabel(undefined), "your plan price");
});
test("billingMail: every charge-related mail names amount, date, monthly cadence and cancellation; no address → null; unknown kind → null", () => {
  const end = T0 + PROVISIONAL_TRIAL_DAYS * DAY_MS;
  for (const kind of ["nudge_unfiled", "charge_ahead", "trial_started"]) {
    const m = billingMail({ kind, team: prov(), dashboardUrl: "https://app.test/dashboard" });
    assert.equal(m.to, "pat@example.com"); assert.equal(m.kind, kind);
    assert.match(m.text, /\$497/); assert.match(m.text, new RegExp(formatChargeDate(end))); assert.match(m.text, /month/i); assert.match(m.text, /cancel/i);
    assert.match(m.text, /https:\/\/app\.test\/dashboard/); assert.match(m.text, /^Hi Pat,/);
    assert.doesNotMatch(m.text + m.subject, /undefined|null|NaN/);
  }
  assert.match(billingMail({ kind: "charge_ahead", team: prov() }).subject, /\$497 will be charged on/);
  assert.equal(billingMail({ kind: "nudge_unfiled", team: prov({ broker_email: undefined }) }), null);
  assert.equal(billingMail({ kind: "other", team: prov() }), null);
  assert.equal(billingMail({}), null);
  const anon = billingMail({ kind: "trial_started", team: prov({ broker_name: undefined, plan: "mystery", trial_end: undefined }) });
  assert.match(anon.text, /^Hi,/); assert.match(anon.text, /your plan price/); assert.match(anon.text, /the end of your trial/);
});
test("trialStartedSentence is what the approval mail appends", () => {
  const s = trialStartedSentence(prov({ plan: "solo", trial_end: Date.UTC(2026, 10, 1) }));
  assert.equal(s, "Your 7-day free trial starts now: your card is charged $149 on November 1, 2026, then monthly. Cancel any time from your dashboard.");
});

// ── wiring contracts (static) ─────────────────────────────────────────────────
test("dashboard wires the policy: extend on submit, start on live (real and simulated), reminder pass on the poll tick, status exposes the phase", () => {
  const dash = read("../lambda_src/dashboard/index.mjs");
  assert.match(dash, /regLog\(\{ event: "A2P_REGISTRATION_SUBMITTED"[^\n]*\n\s*await extendTrialOnSubmit\(doc, teamId, team\);/, "real submit extends the trial right after the Twilio filing succeeds");
  assert.match(dash, /regLog\(\{ event: "A2P_REGISTRATION_SIMULATED", teamId \}\);\n\s*await startTrialOnLive\(doc, teamId, team\);/, "simulated approval starts the trial");
  assert.match(dash, /if \(transition\.type === "live"\) await startTrialOnLive\(doc, teamId, team\);\n\s*await notifyRegistration\(/, "real approval starts the trial BEFORE the approval mail is built");
  assert.match(dash, /const poll = await runRegistrationPoll\(\);\n\s*const billing = await runBillingReminders\(\);/, "reminder pass rides the 15-minute tick");
  assert.match(dash, /billing_phase:\s+m\.billing_phase \?\? null/); assert.match(dash, /trial_end:\s+m\.trial_end \?\? null/);
  assert.match(dash, /team\?\.billing_phase === "trial" \? `\\n\\n\$\{trialStartedSentence\(team\)\}` : ""/, "approval mails carry the charge date");
  assert.match(read("../iam.tf"), /"dynamodb:LeadingKeys" = \["REGISTRATION#PENDING", "BILLING#PROVISIONAL"\]/, "the dashboard role may Query the provisional partition");
  const webhook = read("../lambda_src/stripe_webhook/index.mjs");
  assert.doesNotMatch(webhook, /incomingPhoneNumbers\.create|availablePhoneNumbers/, "no number purchase at checkout");
  assert.doesNotMatch(webhook, /import twilio/, "stripe_webhook no longer needs the Twilio client");
  assert.match(webhook, /trialEndS: stripeEvent\.data\?\.object\?\.trial_end \?\? null/);
});
