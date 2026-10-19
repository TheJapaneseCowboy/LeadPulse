/**
 * Lead-texting activation (dashboard/activation.mjs) and the sender-approval
 * gate it mirrors in sms_provider.mjs and intake_rules.mjs.
 *
 * Paid access and permission to text leads are separate: a paid, onboarded,
 * FUB-connected team with sources and agents is NOT active until its own A2P
 * registration is live and its number is attached. Negative cases first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activationState, isSenderApproved, registrationDetail, isSoloPlan, REQUIRED_STEPS } from "../lambda_src/dashboard/activation.mjs";
import { isSenderApproved as workerApproved } from "../lambda_src/fub_lead_worker/intake_rules.mjs";
import { isSenderApproved as providerApproved, isTenantSender, pauseReason, smsRoute } from "../lambda_src/ai/sms_provider.mjs";

const READY = Object.freeze({
  team_id: "TEAM-x", subscription_status: "active", onboarding_complete: true, fub_auth_method: "oauth",
  fub_intake_sources: ["zillow"], fub_intake_tags: [],
  a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100",
});
const rulesOf = (t) => ({ sources: t.fub_intake_sources ?? [], tags: t.fub_intake_tags ?? [] });

// ── sender approval: one rule, three copies ───────────────────────────────────
const SENDER_TABLE = [
  ["fresh paid tenant (number bought, nothing registered)",        { twilio_number: "+1", messaging_service_sid: "" },                         false],
  ["registration in review",                                       { twilio_number: "+1", a2p_status: "in_review" },                           false],
  ["registration rejected",                                        { twilio_number: "+1", a2p_status: "rejected", messaging_service_sid: "MG" }, false],
  ["live but no messaging service recorded",                       { twilio_number: "+1", a2p_status: "live" },                                false],
  ["live, service recorded, but no number",                        { a2p_status: "live", messaging_service_sid: "MG" },                        false],
  ["live + service + number",                                      { twilio_number: "+1", a2p_status: "live", messaging_service_sid: "MG" },   true],
  ["no team",                                                      null,                                                                       false],
];
test("isSenderApproved agrees across dashboard/activation, fub_lead_worker/intake_rules and ai/sms_provider", () => {
  for (const [label, team, expected] of SENDER_TABLE) {
    assert.equal(isSenderApproved(team), expected, `activation: ${label}`);
    assert.equal(workerApproved(team), expected, `intake_rules: ${label}`);
    assert.equal(providerApproved(team), expected, `sms_provider: ${label}`);
  }
});

// ── the send gate ─────────────────────────────────────────────────────────────
test("sms_provider: an unapproved tenant number is paused as sender_not_approved; platform-number traffic is not", () => {
  const pending = { ...READY, a2p_status: "in_review", messaging_service_sid: undefined };
  assert.equal(pauseReason(pending, { from: pending.twilio_number }), "sender_not_approved");
  assert.equal(pauseReason(pending), "sender_not_approved", "missing from = tenant traffic (fail closed)");
  assert.equal(smsRoute({ team: pending, to: "+15125550199", from: pending.twilio_number }), "paused");
  assert.equal(smsRoute({ team: pending, to: "+15125550199" }), "paused");
  // Platform → customer (onboarding welcome SMS from the platform number) is not gated by the tenant's registration.
  assert.equal(isTenantSender(pending, "+18005550100"), false);
  assert.equal(pauseReason(pending, { from: "+18005550100" }), null);
  assert.equal(smsRoute({ team: pending, to: "+15125550199", from: "+18005550100" }), "real");
  // Precedence: the paid/paused reasons are named before registration.
  assert.equal(pauseReason({ ...pending, subscription_status: "canceled" }), "subscription_inactive");
  assert.equal(pauseReason({ ...pending, sending_paused: true }), "sending_paused");
  // Approved tenant sends for real from its own number.
  assert.equal(pauseReason(READY, { from: READY.twilio_number }), null);
  assert.equal(smsRoute({ team: READY, to: "+15125550199", from: READY.twilio_number }), "real");
  // Simulated tenants are never gated (dev simulator keeps capturing).
  assert.equal(smsRoute({ team: { ...pending, simulated: true }, to: "+15125550199" }), "simulated");
});

// ── activation state ──────────────────────────────────────────────────────────
test("every required step must be done; the first missing step is the next action", () => {
  assert.deepEqual([...REQUIRED_STEPS], ["paid", "account", "fub", "sources", "agents", "registration", "sender"]);
  const a = activationState({ team: READY, agentsCount: 3, rules: rulesOf(READY), registration: { status: "live" } });
  assert.equal(a.lead_texting_active, true); assert.deepEqual(a.missing, []); assert.equal(a.next, null);
  const cases = [
    ["unpaid",       { ...READY, subscription_status: "past_due" }, 3, "paid"],
    ["not onboarded", { ...READY, onboarding_complete: false }, 3, "account"],
    ["no FUB",       { ...READY, fub_auth_method: null }, 3, "fub"],
    ["no sources",   { ...READY, fub_intake_sources: [], fub_intake_tags: [] }, 3, "sources"],
    ["no agents",    READY, 0, "agents"],
    ["registration pending", { ...READY, a2p_status: "in_review", messaging_service_sid: undefined }, 3, "registration"],
  ];
  for (const [label, team, agents, expectedNext] of cases) {
    const s = activationState({ team, agentsCount: agents, rules: rulesOf(team), registration: team.a2p_status === "in_review" ? { status: "in_review" } : { status: "live" } });
    assert.equal(s.lead_texting_active, false, label);
    assert.equal(s.next?.key, expectedNext, `${label}: next`);
    assert.ok(s.missing.includes(expectedNext), `${label}: missing`);
  }
});
test("Solo plan: the broker is the agent, so an empty roster completes the agents step; every other plan still needs one", () => {
  const solo = { ...READY, plan: "solo", max_agents: 1 };
  const s = activationState({ team: solo, agentsCount: 0, rules: rulesOf(solo), registration: { status: "live" } });
  assert.equal(s.lead_texting_active, true, "Solo with no roster must read Active (routing/handoff.mjs SOLO_BROKER takes the handoffs)");
  assert.deepEqual(s.missing, []);
  assert.equal(s.steps.find((x) => x.key === "agents").done, true);
  // A Solo tenant that did add an agent is still done; a Solo tenant missing anything else is still not active.
  assert.equal(activationState({ team: solo, agentsCount: 1, rules: rulesOf(solo), registration: { status: "live" } }).lead_texting_active, true);
  const unreg = activationState({ team: { ...solo, a2p_status: "in_review", messaging_service_sid: undefined }, agentsCount: 0, rules: rulesOf(solo), registration: { status: "in_review" } });
  assert.equal(unreg.lead_texting_active, false); assert.equal(unreg.next?.key, "registration"); assert.equal(unreg.waiting_on_carrier, true);
  // Team, Brokerage, unknown and missing plans with an empty roster: agents is the next step.
  for (const plan of ["team", "brokerage", "TEAM ", "", undefined, null, 1]) {
    const t = { ...READY, plan };
    const st = activationState({ team: t, agentsCount: 0, rules: rulesOf(t), registration: { status: "live" } });
    assert.equal(st.lead_texting_active, false, `plan ${JSON.stringify(plan)}`);
    assert.equal(st.next?.key, "agents", `plan ${JSON.stringify(plan)}`);
  }
  // Plan matching is case-insensitive and type-safe.
  assert.equal(isSoloPlan({ plan: "Solo" }), true); assert.equal(isSoloPlan({ plan: "solo" }), true);
  for (const bad of [{ plan: "solo-ish" }, { plan: ["solo"] }, { plan: null }, {}, null, undefined]) assert.equal(isSoloPlan(bad), false, JSON.stringify(bad));
  // agentsCount garbage never completes the step for a non-Solo plan.
  for (const n of [undefined, null, NaN, "3", -1, 0]) {
    const st = activationState({ team: READY, agentsCount: n, rules: rulesOf(READY), registration: { status: "live" } });
    assert.equal(st.steps.find((x) => x.key === "agents").done, n === "3", `agentsCount ${String(n)}`);
  }
});

test("a paid, fully set-up team waiting only on the carriers is reported as waiting_on_carrier, never active", () => {
  const team = { ...READY, a2p_status: "in_review", messaging_service_sid: undefined };
  const s = activationState({ team, agentsCount: 4, rules: rulesOf(team), registration: { status: "in_review" } });
  assert.equal(s.lead_texting_active, false);
  assert.deepEqual(s.missing, ["registration", "sender"]);
  assert.equal(s.waiting_on_carrier, true);
  assert.match(s.next.action, /review in progress/i);
  // Same team with sources missing too: not "waiting on carrier", the customer still has work.
  const s2 = activationState({ team: { ...team, fub_intake_sources: [] }, agentsCount: 4, rules: { sources: [], tags: [] }, registration: { status: "in_review" } });
  assert.equal(s2.waiting_on_carrier, false); assert.equal(s2.next.key, "sources");
});
test("registrationDetail: live beats the row; rejected/error/draft/not started each carry a customer action", () => {
  assert.equal(registrationDetail({ a2p_status: "live" }, null).state, "live");
  assert.match(registrationDetail({}, { status: "rejected", rejection: { reason: "EIN mismatch." } }).action, /EIN mismatch/);
  assert.equal(registrationDetail({}, { status: "error" }).state, "error");
  assert.equal(registrationDetail({}, { status: "draft" }).state, "draft");
  assert.equal(registrationDetail({}, null).state, "not_started");
  assert.equal(registrationDetail({}, { status: "in_review" }).action.includes("Nothing to do"), true);
});
test("the activation flag is never derived from the UI: a green registration row without a2p_status on the team is not active", () => {
  const s = activationState({ team: { ...READY, a2p_status: undefined, messaging_service_sid: undefined }, agentsCount: 3, rules: rulesOf(READY), registration: { status: "live" } });
  assert.equal(s.lead_texting_active, false);
  assert.deepEqual(s.missing, ["registration", "sender"]);
});

// ── copies ────────────────────────────────────────────────────────────────────
test("sms_provider.mjs copies all carry the sender-approval gate (byte-identical to ai/)", () => {
  const read = (rel) => readFileSync(new URL(`../lambda_src/${rel}/sms_provider.mjs`, import.meta.url), "utf8");
  const canonical = read("ai");
  assert.match(canonical, /export function isSenderApproved/);
  for (const d of ["routing", "escalation", "nurture", "conversation/outbox_flush", "onboarding", "missed_call", "simulator"]) assert.equal(read(d), canonical, `${d} drifted`);
});
