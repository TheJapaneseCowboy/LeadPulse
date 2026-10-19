import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeRng, seedFrom } from "../lambda_src/simulator/rng.mjs";
import {
  SIM_AGENTS, SIM_AGENT_PHONES, SIM_INTAKE_SOURCES, PERSONA_BEHAVIOUR, buildSimPerson, fictionalPhone, personIdFor, backfillTranscript,
  SIM_BROKER, SOLO_BROKER_AGENT_ID, simProfile,
} from "../lambda_src/simulator/personas.mjs";
import { SOLO_BROKER_AGENT_ID as ROUTING_SOLO_BROKER_AGENT_ID } from "../lambda_src/routing/handoff.mjs";
import {
  HOUR_WEIGHTS, expectedLeadsThisTick, leadsDueThisTick, replyDueMs, backfillArrivals, localHour, utcOffsetHours, LEAD_TZ,
} from "../lambda_src/simulator/schedule.mjs";
import { twilioSignature, twilioInboundRequest, fubSignature, fubWebhookRequest } from "../lambda_src/simulator/signing.mjs";
import { generateBackfill, leadItemFromPerson, convItem, pickShowingStart } from "../lambda_src/simulator/backfill.mjs";
import { isFictionalNumber } from "../lambda_src/ai/sms_provider.mjs";
import { isGenuineInboundLead, normalizeFubPerson } from "../lambda_src/fub_lead_worker/gate.mjs";
import { computeFubSignature, verifyFubSignature, parseWebhookEvent } from "../lambda_src/fub_webhook_receiver/signature.mjs";
import { computeMetrics } from "../lambda_src/dashboard/metrics.mjs";
import { isQuietHours } from "../lambda_src/ai/comms.mjs";

// Dev simulator, part 2: the engine's pure modules. The handler
// (lambda_src/simulator/index.mjs) composes these against DynamoDB and the
// public webhook routes; everything it decides is decided here.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const NOW = Date.parse("2026-10-05T16:00:00Z");   // 12:00 Eastern

// ── RNG ───────────────────────────────────────────────────────────────────────
test("rng is deterministic per seed and uniform-ish", () => {
  const a = makeRng("x"), b = makeRng("x");
  assert.deepEqual([a.next(), a.int(1, 6), a.pick([1, 2, 3])], [b.next(), b.int(1, 6), b.pick([1, 2, 3])]);
  assert.notEqual(seedFrom("x"), seedFrom("y"));
  const r = makeRng(42); let sum = 0; for (let i = 0; i < 2000; i++) sum += r.next();
  assert.ok(Math.abs(sum / 2000 - 0.5) < 0.03);
  const w = makeRng(7).weighted([["a", 0], ["b", 1]]);
  assert.equal(w, "b");
});

// ── Personas ──────────────────────────────────────────────────────────────────
test("every mock agent and lead phone is in the fictional block; ids never collide", () => {
  for (const a of SIM_AGENTS) assert.ok(isFictionalNumber(a.phone_number), a.phone_number);
  assert.equal(SIM_AGENT_PHONES.size, 4);
  const phones = new Set(), ids = new Set();
  for (let seq = 1; seq <= 500; seq++) {
    const ph = fictionalPhone(seq);
    assert.ok(isFictionalNumber(ph));
    assert.ok(!SIM_AGENT_PHONES.has(ph), "lead phone collides with an agent phone");
    phones.add(ph); ids.add(personIdFor(seq));
  }
  assert.equal(phones.size, 500);
  assert.equal(ids.size, 500);
});
test("buildSimPerson passes the FUB intake gate with the simulator's allowlist and normalizes to E.164", () => {
  const rng = makeRng("p");
  for (let seq = 1; seq <= 50; seq++) {
    const person = buildSimPerson({ seq, nowMs: NOW, rng });
    const verdict = isGenuineInboundLead(person, { allowSources: SIM_INTAKE_SOURCES, allowTags: [] }, 0);
    assert.deepEqual(verdict, { enroll: true, reason: "ok" }, `${person.source}`);
    const norm = normalizeFubPerson(person, "T1");
    assert.equal(norm.phone, fictionalPhone(seq));
    assert.equal(norm.lead_id, `LEAD#${fictionalPhone(seq)}`);
    assert.equal(norm.fub_person_id, String(personIdFor(seq)));
    assert.ok(PERSONA_BEHAVIOUR[person._sim.type], "unknown persona type");
  }
});
test("persona mix and behaviour tables are complete", () => {
  for (const [type, b] of Object.entries(PERSONA_BEHAVIOUR)) {
    assert.ok(b.delayMin[0] >= 1 && b.delayMin[1] > b.delayMin[0], type);
    assert.ok(b.silent >= 0 && b.silent < 1 && b.books >= 0 && b.books <= 1, type);
    assert.ok(b.brief.length > 40, type);
    const script = backfillTranscript(type, { name: "Ada Lovelace", property: "1 Main St", aiName: "Sarah", brokerage: "Northbridge Realty Group" });
    assert.equal(script[0].role, "assistant");
    assert.match(script[0].content, /Reply STOP/);
    assert.match(script[0].content, /Ada/);
  }
});

// ── Schedule ──────────────────────────────────────────────────────────────────
test("arrival curve integrates to the daily rate over 96 ticks and favours daytime", () => {
  let total = 0;
  const day0 = Date.parse("2026-10-05T04:00:00Z");   // midnight Eastern (EDT)
  for (let i = 0; i < 96; i++) total += expectedLeadsThisTick({ nowMs: day0 + i * 15 * 60_000, dailyRate: 3.5 });
  assert.ok(Math.abs(total - 3.5) < 1e-9, `got ${total}`);
  assert.ok(HOUR_WEIGHTS[18] > HOUR_WEIGHTS[3] * 10);
  assert.equal(localHour(Date.parse("2026-10-05T16:00:00Z")), 12);
  assert.equal(utcOffsetHours(Date.parse("2026-10-05T16:00:00Z")), -4);
  assert.equal(utcOffsetHours(Date.parse("2026-12-05T16:00:00Z")), -5);
  assert.equal(LEAD_TZ, "America/New_York");
});
test("lead-local time matches the AI's quiet-hours zone for fictional numbers (no 3 a.m. texts)", () => {
  // ai/comms.mjs falls back to America/New_York for the unknown 500 area code; the
  // simulator must express its curve in the same zone or leads arrive in quiet hours.
  assert.equal(isQuietHours("+15005551234", Date.parse("2026-10-05T16:00:00Z")), false);   // noon ET
  assert.equal(isQuietHours("+15005551234", Date.parse("2026-10-06T03:00:00Z")), true);    // 11 pm ET
  assert.equal(localHour(Date.parse("2026-10-06T03:00:00Z")), 23);
});
test("leadsDueThisTick averages the daily rate across a simulated month", () => {
  const rng = makeRng("month");
  let n = 0;
  const start = Date.parse("2026-10-01T04:00:00Z");
  for (let t = 0; t < 30 * 96; t++) n += leadsDueThisTick({ nowMs: start + t * 15 * 60_000, dailyRate: 3.5 }, rng);
  assert.ok(n / 30 > 2.6 && n / 30 < 4.4, `avg/day ${n / 30}`);
});
test("replyDueMs: silent personas never answer, next-day personas answer 14–20 h later, otherwise within the delay band", () => {
  const rng = makeRng("r");
  const b = PERSONA_BEHAVIOUR.buyer_warm;
  assert.equal(replyDueMs({ sentMs: 0, behaviour: b, sim: { silent: true }, rng, turnIndex: 0 }), null);
  const nd = replyDueMs({ sentMs: 0, behaviour: b, sim: { next_day: true }, rng, turnIndex: 0 });
  assert.ok(nd >= 14 * 3_600_000 && nd <= 20 * 3_600_000);
  for (let i = 0; i < 20; i++) {
    const d = replyDueMs({ sentMs: 0, behaviour: b, sim: {}, rng, turnIndex: 1 });
    assert.ok(d >= b.delayMin[0] * 60_000 && d <= b.delayMin[1] * 60_000);
  }
  assert.equal(replyDueMs({ sentMs: 0, behaviour: b, sim: {}, rng, turnIndex: b.maxTurns }), null);
  assert.equal(replyDueMs({ sentMs: 0, behaviour: undefined, sim: {}, rng }), null);
});
test("backfillArrivals: 3–4 per day over 21 days, all in the past, sorted", () => {
  const arr = backfillArrivals({ nowMs: NOW, days: 21, rng: makeRng("b") });
  assert.ok(arr.length >= 63 && arr.length <= 84, `${arr.length}`);
  assert.ok(arr.every((t) => t < NOW));
  assert.deepEqual(arr, [...arr].sort((a, b) => a - b));
});

// ── Signing: must match what the receivers verify ─────────────────────────────
test("FUB webhook signature verifies with the receiver's own verifyFubSignature", () => {
  const req = fubWebhookRequest({ apiBaseUrl: "https://api.dev.appointmentturn.com", systemKey: "sys-key", teamId: "TEAM-1", event: "peopleCreated", resourceIds: [9000001], nowMs: 5 });
  assert.equal(req.url, "https://api.dev.appointmentturn.com/v1/webhook/fub/TEAM-1");
  assert.equal(req.headers["FUB-Signature"], computeFubSignature(req.body, "sys-key"));
  assert.equal(verifyFubSignature(req.body, req.headers["FUB-Signature"], "sys-key"), true);
  assert.equal(verifyFubSignature(req.body, req.headers["FUB-Signature"], "other"), false);
  const evt = parseWebhookEvent(req.body);
  assert.equal(evt.event, "peopleCreated");
  assert.deepEqual(evt.resourceIds, ["9000001"]);
  assert.equal(fubSignature("x", "k"), computeFubSignature("x", "k"));
});
test("Twilio inbound signature follows Twilio's algorithm (url + sorted key/value, HMAC-SHA1 base64) over the exact form body", () => {
  // Same construction as cicd/gates/dev_e2e.mjs, which passes against the real
  // ingest validator in dev; twilio.validateRequest is not available offline.
  const req = twilioInboundRequest({ apiBaseUrl: "https://api.dev.appointmentturn.com", authToken: "tok", from: "+15005551001", to: "+15550001111", body: "Sure, Thursday works", messageSid: "SIM1", nowMs: 1 });
  assert.equal(req.url, "https://api.dev.appointmentturn.com/v1/webhook/twilio");
  assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
  const params = Object.fromEntries(new URLSearchParams(req.body).entries());
  assert.deepEqual(params, { Body: "Sure, Thursday works", From: "+15005551001", MessageSid: "SIM1", NumMedia: "0", To: "+15550001111" });
  assert.equal(req.headers["X-Twilio-Signature"], twilioSignature("tok", req.url, params));
  assert.notEqual(req.headers["X-Twilio-Signature"], twilioSignature("other", req.url, params));
  // Known vector: Twilio docs example (https://www.twilio.com/docs/usage/webhooks/webhooks-security)
  const docsParams = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
  assert.equal(twilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", docsParams), "0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
});

// ── Backfill ──────────────────────────────────────────────────────────────────
test("generateBackfill: deterministic, 21 days, product row shapes", () => {
  const a = generateBackfill({ teamId: "T1", nowMs: NOW });
  const b = generateBackfill({ teamId: "T1", nowMs: NOW });
  assert.deepEqual(a.leads.map((l) => l.SK), b.leads.map((l) => l.SK));
  assert.ok(a.leadCount >= 63 && a.leadCount <= 84);
  assert.equal(a.persons.length, a.leadCount);
  assert.equal(new Set(a.leads.map((l) => l.SK)).size, a.leadCount, "duplicate lead keys");
  for (const l of a.leads) {
    assert.equal(l.PK, "TEAM#T1#LEAD");
    assert.equal(l.gsi1pk, "TEAM#T1#LEAD");
    assert.equal(l.gsi1sk, l.created_at);
    assert.ok(isFictionalNumber(l.phone));
    assert.ok(["PENDING", "CLAIMED"].includes(l.routing_status));
    if (l.routing_status === "CLAIMED") assert.ok(SIM_AGENTS.some((ag) => ag.agent_id === l.assigned_agent) && l.claimed_at > Date.parse(l.created_at));
    assert.ok(Date.parse(l.created_at) < NOW);
  }
  for (const c of a.convs) {
    assert.equal(c.PK, "TEAM#T1#CONV");
    assert.match(c.SK, /^\+1500555\d{4}#\d{13}$/);
    assert.ok(["user", "assistant"].includes(c.role));
    assert.equal(c.channel, "sms");
  }
  for (const ap of a.appts) {
    assert.equal(ap.PK, "TEAM#T1#APPT");
    assert.match(ap.SK, /^LEAD#\+1500555\d{4}#\d{4}-\d{2}-\d{2}T/);
    assert.equal(ap.status, "CONFIRMED");
    assert.ok(SIM_AGENTS.some((ag) => ag.agent_id === ap.agent_id));
  }
  for (const e of a.lpp) { assert.equal(e.PK, "TEAM#T1#LPP"); assert.ok([1, -1].includes(e.delta)); }
  assert.equal(a.nextSeq, 1 + a.leadCount);
  const claimed = a.leads.filter((l) => l.routing_status === "CLAIMED").length;
  assert.ok(claimed / a.leadCount > 0.45 && claimed / a.leadCount < 0.9, `claimed share ${claimed / a.leadCount}`);
  assert.ok(a.appts.length >= 5 && a.appts.length <= claimed);
});
// ── Solo profile (dashboard Solo | Team switch) ───────────────────────────────
test("simProfile: Team = four roster agents who claim; Solo = empty roster, the broker alone claims; anything else is Team", () => {
  const team = simProfile("team");
  assert.equal(team.profile, "team"); assert.equal(team.plan, "team"); assert.equal(team.maxAgents, 4);
  assert.deepEqual(team.rosterAgents, SIM_AGENTS); assert.deepEqual(team.claimers, SIM_AGENTS);
  assert.deepEqual(team.claimerPhones, SIM_AGENT_PHONES);
  const solo = simProfile("solo");
  assert.equal(solo.profile, "solo"); assert.equal(solo.plan, "solo"); assert.equal(solo.maxAgents, 1);
  assert.deepEqual(solo.rosterAgents, [], "Solo writes NO agent rows: routing must see an empty roster");
  assert.deepEqual(solo.claimers, [SIM_BROKER]);
  assert.deepEqual([...solo.claimerPhones], [SIM_BROKER.phone_number]);
  for (const other of ["SOLO", "Solo "]) assert.equal(simProfile(other).profile, other.trim().toLowerCase() === "solo" ? "solo" : "team");
  for (const other of [undefined, null, "", "brokerage", 3, {}]) assert.equal(simProfile(other).profile, "team", String(other));
  // The broker persona claims under the exact agent id the product's SOLO_BROKER path writes.
  assert.equal(SIM_BROKER.agent_id, SOLO_BROKER_AGENT_ID);
  assert.equal(SOLO_BROKER_AGENT_ID, ROUTING_SOLO_BROKER_AGENT_ID, "simulator and routing disagree on the Solo broker's agent id");
  // Phone 0005: fictional and clear of agents (0001–0004), team numbers (0100–0999) and leads (1000–9999).
  assert.ok(isFictionalNumber(SIM_BROKER.phone_number));
  assert.equal(SIM_AGENT_PHONES.has(SIM_BROKER.phone_number), false);
  const sfx = Number(SIM_BROKER.phone_number.slice(-4));
  assert.ok(sfx < 100, SIM_BROKER.phone_number);
  assert.notEqual(SIM_BROKER.phone_number, fictionalPhone(1000));
});

test("generateBackfill (solo): every claimed lead is the broker's, no LPP events, appointments carry SOLO_BROKER, still deterministic", () => {
  const a = generateBackfill({ teamId: "T1", nowMs: NOW, profile: "solo" });
  const b = generateBackfill({ teamId: "T1", nowMs: NOW, profile: "solo" });
  assert.deepEqual(a.leads.map((l) => [l.SK, l.routing_status, l.assigned_agent ?? null]), b.leads.map((l) => [l.SK, l.routing_status, l.assigned_agent ?? null]));
  assert.ok(a.leadCount >= 63 && a.leadCount <= 84);
  const claimed = a.leads.filter((l) => l.routing_status === "CLAIMED");
  assert.ok(claimed.length / a.leadCount > 0.45 && claimed.length / a.leadCount < 0.9, `claimed share ${claimed.length / a.leadCount}`);
  for (const l of claimed) {
    assert.equal(l.assigned_agent, SOLO_BROKER_AGENT_ID, l.SK);
    assert.ok(l.claimed_at > Date.parse(l.created_at));
  }
  for (const l of a.leads) assert.equal(SIM_AGENTS.some((ag) => ag.agent_id === l.assigned_agent), false, "a Team agent id leaked into the Solo history");
  assert.deepEqual(a.lpp, [], "the real SOLO_BROKER path writes no LPP (escalation/solo.mjs never penalizes)");
  assert.deepEqual(a.agentStats, {}, "no roster rows to score");
  assert.ok(a.appts.length >= 5 && a.appts.length <= claimed.length);
  for (const ap of a.appts) { assert.equal(ap.agent_id, SOLO_BROKER_AGENT_ID); assert.equal(ap.agent_name, SIM_BROKER.name); assert.equal(ap.status, "CONFIRMED"); }
  // Same arrivals (same lead phones, same count) as the Team history of the same tenant; the outcome differs.
  const t = generateBackfill({ teamId: "T1", nowMs: NOW, profile: "team" });
  assert.deepEqual(a.leads.map((l) => l.SK), t.leads.map((l) => l.SK));
  assert.ok(t.lpp.length > 0 && Object.keys(t.agentStats).length === 4, "Team history unchanged");
  // Unknown profile = Team; the default is Team.
  assert.deepEqual(generateBackfill({ teamId: "T1", nowMs: NOW, profile: "x" }).agentStats, t.agentStats);
  assert.deepEqual(generateBackfill({ teamId: "T1", nowMs: NOW }).agentStats, t.agentStats);
});

test("generateBackfill output feeds the dashboard metrics tile math", () => {
  const g = generateBackfill({ teamId: "T1", nowMs: NOW });
  const m = computeMetrics({ leads: g.leads, convTurns: g.convs, appts: g.appts, counters: { leads_received_total: g.leadCount } });
  assert.equal(m.leads_received, g.leadCount);
  assert.equal(m.appointments_booked, g.appts.length);
  assert.equal(m.responded, g.leadCount);          // every lead got a first AI text within 45 s
  assert.equal(m.under_60s_rate, 100);
  assert.equal(m.active_conversations, g.leads.filter((l) => l.routing_status === "PENDING").length);
});
test("leadItemFromPerson / convItem / pickShowingStart helpers", () => {
  const person = buildSimPerson({ seq: 3, nowMs: NOW, rng: makeRng("z") });
  const lead = leadItemFromPerson({ teamId: "T1", person, createdMs: NOW - 1000 });
  assert.equal(lead.fub_person_id, String(person.id));
  assert.equal(lead.property_address, person._sim.property_address);
  assert.equal(lead.simulated, true);
  const c = convItem({ teamId: "T1", phone: "+15005551003", role: "assistant", content: "hi", atMs: NOW });
  assert.equal(c.SK, `+15005551003#${NOW}`);
  const rng = makeRng("s");
  for (let i = 0; i < 30; i++) {
    const iso = pickShowingStart(NOW, rng);
    const d = new Date(iso);
    assert.ok(d.getTime() > NOW && d.getUTCDay() !== 0 && d.getUTCDay() !== 6, iso);
  }
});

// ── Handler wiring contracts ──────────────────────────────────────────────────
test("simulator handler only acts on SIM_TEAM_IDS, through the public webhook routes, with per-tenant locking", () => {
  const src = read("../lambda_src/simulator/index.mjs");
  assert.ok(src.includes('process.env.SIM_TEAM_IDS'));
  assert.ok(src.includes('event: "peopleCreated"') && src.includes('event: "textMessagesCreated"'));
  assert.ok(src.includes("twilioInboundRequest(") && src.includes("fubWebhookRequest("));
  assert.ok(src.includes("acquireLock("));
  assert.ok(src.includes('ConditionExpression: "routing_status = :pending"'), "claim must be conditional like the dashboard route");
  assert.ok(src.includes('UpdateExpression: "SET ai_paused = :f, ai_resumed_at = :n, updated_at = :n REMOVE ai_paused_reason"'), "resume must mirror the dashboard route");
  assert.ok(src.includes("simulated = :t"), "tenant must be flagged simulated");
  assert.ok(src.includes("fub_intake_sources = :src"), "intake allowlist must be set or the FUB gate rejects every mock lead");
  // Solo sibling: plan/seat/broker phone pinned, roster loop over the profile's agents (empty for Solo), ready mark per profile.
  assert.ok(src.includes('if (shape.profile === "solo") {') && src.includes('sets.push("#plan = :plan"); values[":plan"] = "solo"'), "solo plan write");
  assert.ok(src.includes("for (const a of shape.rosterAgents) {"), "agent rows must come from the profile, never SIM_AGENTS directly");
  assert.ok(src.includes('SK: profile === "solo" ? SIMCONFIG_SOLO_SK : SIMCONFIG_SK'), "ready mark must land on the requested profile's row");
  assert.ok(src.includes("shape.claimerPhones.has(sms.to)"), "handoff texts are recognised by the profile's claimer phones");
  assert.equal(src.includes("messages.create("), false, "the simulator never sends SMS itself");
  assert.deepEqual(JSON.parse(read("../lambda_src/simulator/package.json")).dependencies, {});
});
test("appointment.mjs copy in the simulator is byte-identical to the ai copy", () => {
  assert.equal(read("../lambda_src/simulator/appointment.mjs"), read("../lambda_src/ai/appointment.mjs"));
});

// ── Handoff parsing against the product's real SMS builders ───────────────────
import { leadNameFromHandoffSms, fictionalTeamNumber } from "../lambda_src/simulator/personas.mjs";
import { buildClaimSms } from "../lambda_src/routing/handoff.mjs";

test("leadNameFromHandoffSms reads every agent handoff text the product sends", () => {
  assert.equal(leadNameFromHandoffSms(buildClaimSms({ name: "Elena Iyer", property_address: "1 Main St" }, "https://app/claim?t=1")), "Elena Iyer");
  // Red-zone blast (routing) and failover (escalation) are inline template strings:
  // assert the templates still have the shape the parser reads, then parse a sample.
  const routing = read("../lambda_src/routing/index.mjs");
  const escalation = read("../lambda_src/escalation/index.mjs");
  assert.ok(routing.includes("🚨 Unclaimed lead — first to respond wins! ${lead.name ?? \"\"} interested in"), "routing blast template changed");
  assert.ok(escalation.includes("`⚡ Unclaimed lead! ${lead?.name ?? \"A lead\"} is interested in`"), "escalation failover template changed");
  assert.equal(leadNameFromHandoffSms("🚨 Unclaimed lead — first to respond wins! Elena Iyer interested in 1 Main St. Claim: https://x"), "Elena Iyer");
  assert.equal(leadNameFromHandoffSms("⚡ Unclaimed lead! Tom & Ana Reyes is interested in 78 Lakeview Dr. First to respond wins. Claim now: https://x"), "Tom & Ana Reyes");
  assert.equal(leadNameFromHandoffSms(buildClaimSms({}, "u")), null);      // nameless lead → nothing to match
  assert.equal(leadNameFromHandoffSms("📅 New booking: Elena Iyer, Thu 2pm"), null);
  assert.equal(leadNameFromHandoffSms(null), null);
});
test("fictionalTeamNumber: deterministic, fictional, clear of agent and lead ranges", () => {
  const n = fictionalTeamNumber("TEAM-abc");
  assert.equal(n, fictionalTeamNumber("TEAM-abc"));
  assert.ok(isFictionalNumber(n));
  const suffix = Number(n.slice(-4));
  assert.ok(suffix >= 100 && suffix <= 999, n);
  assert.ok(!SIM_AGENT_PHONES.has(n));
  assert.notEqual(n, SIM_BROKER.phone_number);
});

// ── Terraform contracts: dev-only, prod untouched ─────────────────────────────
test("simulator.tf: every resource and data source is count-gated by simulator_enabled", () => {
  const tf = read("../simulator.tf");
  const blocks = [...tf.matchAll(/^(resource|data) "([^"]+)" "([^"]+)" \{\n([\s\S]*?)^\}/gm)];
  assert.ok(blocks.length >= 8, `found ${blocks.length} blocks`);
  for (const [, kind, type, name, body] of blocks) {
    assert.match(body, /^\s*count\s*=\s*local\.simulator_count\s*$/m, `${kind} ${type}.${name} is not count-gated`);
  }
  assert.ok(tf.includes("simulator_count = var.simulator_enabled ? 1 : 0"));
  assert.ok(tf.includes('SIM_TEAM_IDS    = join(",", var.simulated_team_ids)'));
  assert.equal(read("../lambda.tf").includes("simulator"), false, "simulator must stay out of local.functions (prod for_each untouched)");
});
test("tfvars: simulator on in dev only; variable has no default so no env can forget it", () => {
  assert.match(read("../dev.tfvars"), /^simulator_enabled\s*=\s*true$/m);
  assert.match(read("../prod.tfvars"), /^simulator_enabled\s*=\s*false$/m);
  assert.match(read("../staging.tfvars"), /^simulator_enabled\s*=\s*false$/m);
  assert.doesNotMatch(read("../prod.tfvars"), /simulated_team_ids/);
  const v = read("../variables.tf");
  const block = v.slice(v.indexOf('variable "simulator_enabled"'), v.indexOf('variable "simulated_team_ids"'));
  assert.ok(block.includes("type        = bool"));
  assert.equal(block.includes("default"), false);
});
test("iam.tf: roles that capture simulated SMS can PutItem", () => {
  const iam = read("../iam.tf");
  assert.ok(iam.includes('["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:TransactWriteItems", "dynamodb:Scan", "dynamodb:PutItem"]'), "routing");
  assert.ok(iam.includes('["dynamodb:Query", "dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:PutItem"]'), "outbox_flush");
  assert.ok(iam.includes('["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]'), "onboarding");
});
