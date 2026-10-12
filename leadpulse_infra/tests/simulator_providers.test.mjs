import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isSimulatedTeam, isFictionalNumber, simSmsPK, simSmsItem, smsRoute, makeSmsSender, SIM_SMS_TTL_S,
  ALLOWED_SUBSCRIPTION_STATES, isSendingPaused, isSubscriptionLive, pauseReason,
} from "../lambda_src/ai/sms_provider.mjs";
import {
  simPK, simResourceKey, simPersonItem, simTextItem, simTimelineItem, simFubResponse, timelineKindFromUrl, SIM_KINDS,
} from "../lambda_src/fub_lead_worker/sim_store.mjs";
import { extractFubPersonId } from "../lambda_src/crm_sync/writeback.mjs";

// Dev simulator, part 1: the provider boundary. Product code is identical in
// dev and prod; a tenant with METADATA.simulated = true (and any +1 500 555
// number) must never reach Twilio or Follow Up Boss. Wiring contracts at the
// bottom keep every call site on the adapter.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// ── Byte-identical copies (per-Lambda zips) ───────────────────────────────────
test("sms_provider.mjs copies are byte-identical across the 7 senders + simulator", () => {
  const canon = read("../lambda_src/ai/sms_provider.mjs");
  for (const d of ["routing", "escalation", "nurture", "conversation/outbox_flush", "onboarding", "missed_call", "simulator"]) {
    assert.equal(read(`../lambda_src/${d}/sms_provider.mjs`), canon, `${d}/sms_provider.mjs drifted`);
  }
});
test("sim_store.mjs copies are byte-identical (fub_lead_worker, crm_sync, simulator)", () => {
  const canon = read("../lambda_src/fub_lead_worker/sim_store.mjs");
  assert.equal(read("../lambda_src/crm_sync/sim_store.mjs"), canon);
  assert.equal(read("../lambda_src/simulator/sim_store.mjs"), canon);
});

// ── Route decision ────────────────────────────────────────────────────────────
test("isSimulatedTeam: only the literal boolean flag counts", () => {
  assert.equal(isSimulatedTeam({ simulated: true }), true);
  assert.equal(isSimulatedTeam({ simulated: "true" }), false);
  assert.equal(isSimulatedTeam({}), false);
  assert.equal(isSimulatedTeam(null), false);
});
test("isFictionalNumber: +1 500 555 xxxx in any formatting, nothing else", () => {
  assert.equal(isFictionalNumber("+15005551234"), true);
  assert.equal(isFictionalNumber("(500) 555-0001"), true);
  assert.equal(isFictionalNumber("5005559999"), true);
  assert.equal(isFictionalNumber("+15005561234"), false);
  assert.equal(isFictionalNumber("+15555550123"), false);
  assert.equal(isFictionalNumber("+1500555123"), false);     // too short
  assert.equal(isFictionalNumber(null), false);
});
test("smsRoute: tenant flag first, fictional destination second, real otherwise", () => {
  assert.equal(smsRoute({ team: { simulated: true }, to: "+15125550100" }), "simulated");
  assert.equal(smsRoute({ team: {}, to: "+15005550100" }), "simulated_fictional");
  assert.equal(smsRoute({ team: undefined, to: "+15005550100" }), "simulated_fictional");
  assert.equal(smsRoute({ team: { subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }, to: "+15125550100" }), "real");
});

// ── Send-time tenant state (emergency stop) ───────────────────────────────────
const ACTIVE = { team_id: "T1", subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" };
const REAL_TO = "+15125550100";
test("ALLOWED_SUBSCRIPTION_STATES: exactly the one live state the product writes, frozen", () => {
  assert.deepEqual([...ALLOWED_SUBSCRIPTION_STATES], ["active"]);
  assert.ok(Object.isFrozen(ALLOWED_SUBSCRIPTION_STATES));
  assert.throws(() => { ALLOWED_SUBSCRIPTION_STATES.push("trialing"); });
});
test("isSendingPaused: only the literal boolean flag counts", () => {
  assert.equal(isSendingPaused({ sending_paused: true }), true);
  assert.equal(isSendingPaused({ sending_paused: "true" }), false);
  assert.equal(isSendingPaused({ sending_paused: 1 }), false);
  assert.equal(isSendingPaused({ sending_paused: false }), false);
  assert.equal(isSendingPaused({}), false);
  assert.equal(isSendingPaused(null), false);
  assert.equal(isSendingPaused(undefined), false);
});
test("isSubscriptionLive: only a string in the allowed set passes; everything else fails closed", () => {
  assert.equal(isSubscriptionLive({ subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }), true);
  for (const team of [
    undefined, null, {}, { subscription_status: null }, { subscription_status: "" },
    { subscription_status: "canceled" }, { subscription_status: "cancelled" }, { subscription_status: "past_due" },
    { subscription_status: "trialing" }, { subscription_status: "ACTIVE" }, { subscription_status: " active" },
    { subscription_status: 1 }, { subscription_status: true }, { subscription_status: ["active"] },
  ]) assert.equal(isSubscriptionLive(team), false, JSON.stringify(team));
  assert.equal(isSubscriptionLive({ subscription_status: "trialing" }, ["active", "trialing"]), true);
});
test("pauseReason: operator flag wins, then inactive subscription, null when live", () => {
  assert.equal(pauseReason({ subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100", sending_paused: true }), "sending_paused");
  assert.equal(pauseReason({ subscription_status: "canceled", sending_paused: true }), "sending_paused");
  assert.equal(pauseReason({ subscription_status: "canceled" }), "subscription_inactive");
  assert.equal(pauseReason({ subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100", sending_paused: false }), null);
  assert.equal(pauseReason(ACTIVE), null);
  assert.equal(pauseReason(null), "subscription_inactive");
});
test("smsRoute: paused by the operator flag, even on an active subscription", () => {
  assert.equal(smsRoute({ team: { ...ACTIVE, sending_paused: true }, to: REAL_TO }), "paused");
  assert.equal(smsRoute({ team: { ...ACTIVE, sending_paused: false }, to: REAL_TO }), "real");
  assert.equal(smsRoute({ team: { ...ACTIVE, sending_paused: "true" }, to: REAL_TO }), "real"); // string is not the flag
});
test("smsRoute: paused by inactive status — missing, null, empty, cancelled, past_due, null/undefined team", () => {
  for (const team of [
    { team_id: "T1" }, { subscription_status: null }, { subscription_status: undefined }, { subscription_status: "" },
    { subscription_status: "canceled" }, { subscription_status: "cancelled" }, { subscription_status: "past_due" },
    { subscription_status: "trialing" }, { subscription_status: "ACTIVE" }, null, undefined,
  ]) assert.equal(smsRoute({ team, to: REAL_TO }), "paused", JSON.stringify(team));
  assert.equal(smsRoute({ to: REAL_TO }), "paused");
  assert.equal(smsRoute(), "paused");
});
test("smsRoute: active subscription + real number → real", () => {
  assert.equal(smsRoute({ team: ACTIVE, to: REAL_TO }), "real");
  assert.equal(smsRoute({ team: { subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100", sending_paused: false }, to: "+447700900123" }), "real");
});
test("smsRoute: simulated tenant stays simulated whatever its state (mock view keeps working)", () => {
  assert.equal(smsRoute({ team: { simulated: true, subscription_status: "canceled" }, to: REAL_TO }), "simulated");
  assert.equal(smsRoute({ team: { simulated: true }, to: REAL_TO }), "simulated");
  assert.equal(smsRoute({ team: { simulated: true, sending_paused: true, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }, to: REAL_TO }), "simulated");
  assert.equal(smsRoute({ team: { simulated: true, sending_paused: true, subscription_status: "past_due" }, to: REAL_TO }), "simulated");
});
test("smsRoute: fictional destination with inactive status or pause flag → simulated_fictional, never paused", () => {
  assert.equal(smsRoute({ team: { subscription_status: "canceled" }, to: "+15005550100" }), "simulated_fictional");
  assert.equal(smsRoute({ team: { ...ACTIVE, sending_paused: true }, to: "+15005550100" }), "simulated_fictional");
  assert.equal(smsRoute({ team: null, to: "(500) 555-0100" }), "simulated_fictional");
});
test("sendSms on the paused route: paused result, sendReal and putSim NOT called, SEND_PAUSED logged with reason sending_paused", async () => {
  const real = [], sim = [], logs = [];
  const send = makeSmsSender({ sendReal: async (m) => { real.push(m); return { sid: "SM1" }; }, putSim: async (i) => sim.push(i), log: (o) => logs.push(o) });
  const r = await send({ team: { ...ACTIVE, sending_paused: true }, teamId: "T1", to: REAL_TO, from: "+15550001111", body: "hello", purpose: "lead" });
  assert.deepEqual(r, { sid: null, paused: true, status: "paused", reason: "sending_paused" });
  assert.equal(real.length, 0);
  assert.equal(sim.length, 0);
  const l = logs.find((x) => x.event === "SEND_PAUSED");
  assert.ok(l, "SEND_PAUSED not logged");
  assert.equal(l.level, "WARN");
  assert.equal(l.teamId, "T1");
  assert.equal(l.route, "paused");
  assert.equal(l.reason, "sending_paused");
  assert.equal(l.subscription_status, "active");
  assert.equal(l.to_suffix, "0100");
  assert.equal(typeof l.ts, "number");
  assert.equal(logs.some((x) => x.event === "SIM_SMS_CAPTURED"), false);
});
test("sendSms on the paused route: inactive subscription → reason subscription_inactive, status echoed (null when missing)", async () => {
  const real = [], logs = [];
  const send = makeSmsSender({ sendReal: async (m) => real.push(m), log: (o) => logs.push(o) });
  const r1 = await send({ team: { team_id: "T1", subscription_status: "past_due" }, to: REAL_TO, from: "+1", body: "x" });
  assert.deepEqual(r1, { sid: null, paused: true, status: "paused", reason: "subscription_inactive" });
  assert.equal(logs.at(-1).subscription_status, "past_due");
  assert.equal(logs.at(-1).teamId, "T1"); // teamId falls back to team.team_id
  const r2 = await send({ team: null, teamId: "T2", to: REAL_TO, from: "+1", body: "x" });
  assert.equal(r2.reason, "subscription_inactive");
  assert.equal(logs.at(-1).subscription_status, null);
  assert.equal(logs.at(-1).teamId, "T2");
  const r3 = await send({ to: REAL_TO, from: "+1", body: "x" });            // no team at all, real number
  assert.equal(r3.paused, true);
  assert.equal(logs.at(-1).teamId, "UNKNOWN");
  assert.equal(real.length, 0);
});
test("sendSms: the paused route never throws and does not touch the capture sequence", async () => {
  const sim = [];
  const send = makeSmsSender({ sendReal: async () => { throw new Error("must not be called"); }, putSim: async (i) => sim.push(i) });
  await assert.doesNotReject(() => send({ team: { sending_paused: true, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }, teamId: "T1", to: REAL_TO, from: "+1", body: "a" }));
  const cap = await send({ team: { simulated: true }, teamId: "T1", to: REAL_TO, from: "+1", body: "b" });
  assert.equal(cap.simulated, true);
  assert.match(sim[0].sid, /000$/); // first capture still seq 0
});
test("sendSms: active subscription, flag false → sendReal exactly as before", async () => {
  const real = [];
  const send = makeSmsSender({ sendReal: async (m) => { real.push(m); return { sid: "SM2" }; } });
  const r = await send({ team: { ...ACTIVE, sending_paused: false }, to: REAL_TO, from: "+15550001111", body: "hi" });
  assert.equal(r.sid, "SM2");
  assert.deepEqual(real, [{ to: REAL_TO, from: "+15550001111", body: "hi" }]);
});

// ── Captured row ──────────────────────────────────────────────────────────────
test("simSmsItem: tenant-scoped partition, time-ordered SK, TTL, body", () => {
  const it = simSmsItem({ teamId: "T1", to: "+15005551000", from: "+15550001111", body: "hi", nowMs: 1_700_000_000_000, seq: 3, purpose: "lead" });
  assert.equal(it.PK, simSmsPK("T1"));
  assert.equal(it.PK, "TEAM#T1#SIMSMS");
  assert.equal(it.SK, "2023-11-14T22:13:20.000Z#+15005551000#003");
  assert.equal(it.direction, "out");
  assert.equal(it.purpose, "lead");
  assert.equal(it.expires_at, 1_700_000_000 + SIM_SMS_TTL_S);
  assert.match(it.sid, /^SIM1700000000000003$/);
});

// ── makeSmsSender ─────────────────────────────────────────────────────────────
test("real tenant → sendReal with Twilio's {to, from, body}; nothing captured", async () => {
  const real = [], sim = [];
  const send = makeSmsSender({ sendReal: async (m) => { real.push(m); return { sid: "SM1" }; }, putSim: async (i) => sim.push(i) });
  const r = await send({ team: { team_id: "T1", subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }, to: "+15125550100", from: "+15550001111", body: "hello" });
  assert.deepEqual(real, [{ to: "+15125550100", from: "+15550001111", body: "hello" }]);
  assert.equal(sim.length, 0);
  assert.equal(r.sid, "SM1");
});
test("simulated tenant → captured, sendReal NEVER called, even for a real-looking number", async () => {
  const real = [], sim = [], logs = [];
  const send = makeSmsSender({ sendReal: async (m) => real.push(m), putSim: async (i) => sim.push(i), log: (o) => logs.push(o) });
  const r = await send({ team: { team_id: "T1", simulated: true }, teamId: "T1", to: "+15125550100", from: "+15550001111", body: "hello", purpose: "lead" });
  assert.equal(real.length, 0);
  assert.equal(sim.length, 1);
  assert.equal(sim[0].PK, "TEAM#T1#SIMSMS");
  assert.equal(sim[0].body, "hello");
  assert.equal(r.simulated, true);
  assert.equal(logs.find((l) => l.event === "SIM_SMS_CAPTURED").route, "simulated");
});
test("fictional destination with no team context → still never sent", async () => {
  const real = [], sim = [];
  const send = makeSmsSender({ sendReal: async (m) => real.push(m), putSim: async (i) => sim.push(i) });
  await send({ to: "+15005551234", from: "+15550001111", body: "x" });
  assert.equal(real.length, 0);
  assert.equal(sim[0].team_id, "UNKNOWN");
});
test("capture failure is swallowed and logged; the message is still not sent", async () => {
  const real = [], logs = [];
  const send = makeSmsSender({ sendReal: async (m) => real.push(m), putSim: async () => { throw new Error("AccessDenied"); }, log: (o) => logs.push(o) });
  const r = await send({ team: { simulated: true }, teamId: "T1", to: "+15125550100", from: "+1", body: "x" });
  assert.equal(real.length, 0);
  assert.equal(r.simulated, true);
  assert.ok(logs.some((l) => l.event === "SIM_SMS_CAPTURE_FAIL" && l.error === "AccessDenied"));
});
test("per-sender sequence keeps same-millisecond captures distinct", async () => {
  const sim = [];
  const send = makeSmsSender({ sendReal: async () => {}, putSim: async (i) => sim.push(i) });
  await send({ team: { simulated: true }, teamId: "T1", to: "+15005550001", from: "+1", body: "a" });
  await send({ team: { simulated: true }, teamId: "T1", to: "+15005550001", from: "+1", body: "b" });
  assert.notEqual(sim[0].SK, sim[1].SK);
  assert.notEqual(sim[0].sid, sim[1].sid);
});

// ── SIM CRM store ─────────────────────────────────────────────────────────────
test("simResourceKey: PERSON#/TEXT# under the tenant's SIM partition", () => {
  assert.deepEqual(simResourceKey("T1", SIM_KINDS.PERSON, 9000001), { PK: "TEAM#T1#SIM", SK: "PERSON#9000001" });
  assert.deepEqual(simResourceKey("T1", SIM_KINDS.TEXT, "7000001"), { PK: "TEAM#T1#SIM", SK: "TEXT#7000001" });
  assert.equal(simPK("T1"), "TEAM#T1#SIM");
});
test("simPersonItem / simTextItem store the FUB-shaped resource verbatim", () => {
  const person = { id: 9000001, firstName: "A", phones: [{ value: "+15005551001" }] };
  const p = simPersonItem({ teamId: "T1", person, nowMs: 1000 });
  assert.equal(p.SK, "PERSON#9000001");
  assert.deepEqual(p.resource, person);
  assert.throws(() => simPersonItem({ teamId: "T1", person: {} }));
  const t = simTextItem({ teamId: "T1", text: { id: 7, isIncoming: false }, nowMs: 1000 });
  assert.equal(t.SK, "TEXT#7");
  assert.equal(t.kind, SIM_KINDS.TEXT);
});
test("timelineKindFromUrl classifies the FUB write endpoints", () => {
  assert.equal(timelineKindFromUrl("https://api.followupboss.com/v1/events"), "event");
  assert.equal(timelineKindFromUrl("https://api.followupboss.com/v1/textMessages"), "text");
  assert.equal(timelineKindFromUrl("https://api.followupboss.com/v1/appointments"), "appointment");
  assert.equal(timelineKindFromUrl("https://api.followupboss.com/v1/notes?x=1"), "note");
  assert.equal(timelineKindFromUrl("https://api.followupboss.com/v1/people/1"), "other");
});
test("simTimelineItem parses the JSON body and indexes person/phone", () => {
  const body = JSON.stringify({ personId: 9000001, message: "hi", isIncoming: false, toNumber: "+15005551001", fromNumber: "+15550001111" });
  const it = simTimelineItem({ teamId: "T1", url: "https://api.followupboss.com/v1/textMessages", body, nowMs: 1_700_000_000_000, seq: 1 });
  assert.equal(it.PK, "TEAM#T1#SIM");
  assert.equal(it.SK, "TIMELINE#2023-11-14T22:13:20.000Z#001");
  assert.equal(it.kind, "text");
  assert.equal(it.person_id, "9000001");
  assert.equal(it.phone, "+15005551001");
  assert.equal(it.payload.message, "hi");
  const ev = simTimelineItem({ teamId: "T1", url: "https://api.followupboss.com/v1/events", body: { person: { phones: [{ value: "+15005551002" }] } } });
  assert.equal(ev.phone, "+15005551002");
  assert.equal(simTimelineItem({ teamId: "T1", url: "x", body: "{not json" }).payload, null);
});
test("simFubResponse: positive integer id crm_sync's extractFubPersonId accepts", async () => {
  const r = simFubResponse({ personId: 9000001 });
  assert.equal(r.ok, true);
  assert.equal(extractFubPersonId(await r.json()), 9000001);
  assert.equal(extractFubPersonId(await simFubResponse({}).json()), 1);
});

// ── Wiring contracts ──────────────────────────────────────────────────────────
const SENDERS = {
  ai: "../lambda_src/ai/index.mjs",
  routing: "../lambda_src/routing/index.mjs",
  escalation: "../lambda_src/escalation/index.mjs",
  nurture: "../lambda_src/nurture/index.mjs",
  outbox_flush: "../lambda_src/conversation/outbox_flush/index.mjs",
  onboarding: "../lambda_src/onboarding/index.mjs",
  missed_call: "../lambda_src/missed_call/index.mjs",
};
test("every SMS-sending Lambda imports the adapter and calls Twilio only through sendReal", () => {
  for (const [name, rel] of Object.entries(SENDERS)) {
    const src = read(rel);
    assert.ok(src.includes('from "./sms_provider.mjs"'), `${name}: adapter not imported`);
    // Every remaining Twilio send is the adapter's sendReal lambda, nothing else
    // (and every real send carries the delivery statusCallback — delivery.mjs).
    const sends = src.match(/client\.messages\.create\(/g) ?? [];
    const viaAdapter = src.match(/sendReal:\s*\(m\)\s*=>\s*client\.messages\.create\(withStatusCallback\(m, process\.env\.API_BASE_URL\)\)/g) ?? [];
    assert.equal(sends.length, viaAdapter.length, `${name}: ${sends.length - viaAdapter.length} direct Twilio send(s) bypass the adapter`);
    assert.ok(sends.length >= 1, `${name}: no Twilio send found at all`);
  }
});
test("stripe_webhook (number purchase) and ingest (inbound validation) are not senders and stay untouched", () => {
  assert.equal(read("../lambda_src/stripe_webhook/index.mjs").includes("sms_provider"), false);
  assert.equal(read("../lambda_src/ingest/index.mjs").includes("sms_provider"), false);
});
test("nurture and outbox_flush resolve the owning tenant per item before sending", () => {
  const n = read(SENDERS.nurture);
  assert.ok(n.includes('IndexName:                 "twilio-number-index"') && n.includes("teamFor(item.twilio_number)"));
  const o = read(SENDERS.outbox_flush);
  assert.ok(o.includes("teamFor(it.team_id)") && o.includes('SK: "METADATA"'));
});
test("fub_lead_worker: simulated tenants skip the OAuth gate and read resources from the SIM store", () => {
  const src = read("../lambda_src/fub_lead_worker/index.mjs");
  assert.ok(src.includes('from "./sim_store.mjs"'));
  assert.ok(src.includes("const simulated = team.simulated === true;"));
  assert.ok(src.includes("simulated ? simResourceGetter(teamId) : await fubResourceGetter(team, teamId)"));
  assert.ok(src.includes("simResourceKey(teamId, kind, id)"));
  assert.equal(src.includes("fetchPerson("), false, "legacy fetchPerson path still present");
});
test("crm_sync: simulated tenants get the SIM client (timeline rows, connected=true)", () => {
  const src = read("../lambda_src/crm_sync/index.mjs");
  assert.ok(src.includes('from "./sim_store.mjs"'));
  assert.ok(src.includes("if (team?.simulated === true) return simFubClient(teamId);"));
  assert.ok(src.includes('return { method: "simulated", post, connected: true };'));
});
test("dashboard: team/status exposes `simulated`; every page renders the banner from it", () => {
  assert.ok(read("../lambda_src/dashboard/index.mjs").includes("simulated:           m.simulated === true"));
  for (const page of ["index.html", "metrics.html", "team.html"]) {
    const html = read(`../../code/dashboard/${page}`);
    assert.ok(html.includes('id="sim-banner"'), `${page}: banner markup missing`);
    assert.ok(html.includes("renderSimBanner("), `${page}: banner never rendered`);
    assert.ok(html.includes("status.simulated === true"), `${page}: banner not driven by team/status.simulated`);
  }
});
