import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SOLO_BROKER_AGENT_ID,
  eligibleAgents,
  toE164,
  brokerAsImplicitAgent,
  selectHandoff,
  CLAIM_PAGE_PATH,
  claimUrlFor,
  buildClaimSms,
  parseQualification, nextStepFrom, CLAIM_SMS_NEXT_STEP_MAX,
  DISPATCH_GUARD_CONDITION, dispatchGuardParams, dispatchGuardReleaseParams,
  POINTER_CAS_CONDITION, POINTER_CAS_MAX_ATTEMPTS, pointerCasParams,
} from "../lambda_src/routing/handoff.mjs";
import { parseQualification as crmParseQualification } from "../lambda_src/crm_sync/writeback.mjs";
import { hotFlag, sanitizeQualification, hotDecision, qualificationUpdateParams, QUALIFICATION_FIELDS, QUALIFICATION_VALUE_MAX } from "../lambda_src/routing/handoff.mjs";
import { applyUpdate, evalCondition } from "./_helpers/fake_aws_sdk.mjs";

// ── fixtures ─────────────────────────────────────────────────────────────────
const agent = (sub, over = {}) => ({
  PK: "TEAM#t1", SK: `AGENT#${sub}`,
  phone_number: "+15550001111", status: "ACTIVE", lpp_score: 5.0,
  ...over,
});

const SOLO_META = {
  PK: "TEAM#t1", SK: "METADATA", team_id: "t1", plan: "solo",
  broker_name: "Jane Broker", broker_phone: "(555) 010-2000",
  twilio_number: "+15559990000",
};

// ── eligibility predicate (must match historical inline filter) ─────────────
test("eligibleAgents: keeps ACTIVE agents with score >= 4.0, boundary inclusive", () => {
  const pool = [
    agent("a", { lpp_score: 4.0 }),
    agent("b", { lpp_score: 3.99 }),
    agent("c", { status: "PAUSED", lpp_score: 9 }),
  ];
  assert.deepEqual(eligibleAgents(pool).map(a => a.SK), ["AGENT#a"]);
});

test("eligibleAgents: missing lpp_score defaults to 5.0 (eligible)", () => {
  const a = agent("a"); delete a.lpp_score;
  assert.equal(eligibleAgents([a]).length, 1);
});

test("eligibleAgents: non-array input yields empty pool", () => {
  assert.deepEqual(eligibleAgents(undefined), []);
  assert.deepEqual(eligibleAgents(null), []);
});

// ── E.164 normalization (broker_phone is stored as raw input) ───────────────
test("toE164: US 10-digit, 11-digit, formatted and already-E.164 inputs", () => {
  assert.equal(toE164("5550102000"), "+15550102000");
  assert.equal(toE164("15550102000"), "+15550102000");
  assert.equal(toE164("(555) 010-2000"), "+15550102000");
  assert.equal(toE164("+445550102000"), "+445550102000");
});

test("toE164: empty / missing input yields empty string", () => {
  assert.equal(toE164(""), "");
  assert.equal(toE164(null), "");
  assert.equal(toE164(undefined), "");
});

// ── implicit solo-broker agent from TEAM METADATA ────────────────────────────
test("brokerAsImplicitAgent: builds an ACTIVE roster-shaped agent from METADATA", () => {
  const b = brokerAsImplicitAgent(SOLO_META);
  assert.equal(b.SK, `AGENT#${SOLO_BROKER_AGENT_ID}`);
  assert.equal(b.agent_id, SOLO_BROKER_AGENT_ID);
  assert.equal(b.status, "ACTIVE");
  assert.equal(b.phone_number, "+15550102000");   // normalized to E.164
  assert.equal(b.name, "Jane Broker");
  assert.equal(b.implicit, true);
});

test("brokerAsImplicitAgent: null when METADATA has no usable broker phone", () => {
  assert.equal(brokerAsImplicitAgent(null), null);
  assert.equal(brokerAsImplicitAgent({}), null);
  assert.equal(brokerAsImplicitAgent({ broker_phone: "" }), null);
});

// ── selectHandoff: multi-agent behavior preserved exactly ────────────────────
test("selectHandoff: eligible pool → ROUND_ROBIN at pointer, newPointer wraps", () => {
  const agents = [agent("a"), agent("b"), agent("c")];
  const d = selectHandoff({ agents, teamMeta: SOLO_META, pointer: 2 });
  assert.equal(d.mode, "ROUND_ROBIN");
  assert.equal(d.selected.SK, "AGENT#c");
  assert.equal(d.newPointer, 0);
});

test("selectHandoff: pointer is normalized modulo the eligible pool size", () => {
  const agents = [agent("a"), agent("b")];
  const d = selectHandoff({ agents, teamMeta: SOLO_META, pointer: 5 });
  assert.equal(d.selected.SK, "AGENT#b");   // 5 % 2 = 1
  assert.equal(d.newPointer, 0);
});

test("selectHandoff: red-zone agents are excluded from the round-robin pool", () => {
  const agents = [agent("a", { lpp_score: 2 }), agent("b")];
  const d = selectHandoff({ agents, teamMeta: SOLO_META, pointer: 0 });
  assert.equal(d.mode, "ROUND_ROBIN");
  assert.equal(d.selected.SK, "AGENT#b");
});

test("selectHandoff: non-empty roster all in Red Zone → RED_ZONE_BLAST, never the broker", () => {
  // Precedence: a real roster (even unroutable) keeps the historical blast
  // path — the solo fallback only applies to an EMPTY roster.
  const agents = [agent("a", { lpp_score: 1 }), agent("b", { status: "PAUSED" })];
  const d = selectHandoff({ agents, teamMeta: SOLO_META, pointer: 0 });
  assert.equal(d.mode, "RED_ZONE_BLAST");
  assert.equal(d.selected, undefined);
});

// ── selectHandoff: KAN-19 solo-tenant fallback ───────────────────────────────
test("selectHandoff: empty roster + broker on METADATA → SOLO_BROKER (KAN-19)", () => {
  const d = selectHandoff({ agents: [], teamMeta: SOLO_META, pointer: 0 });
  assert.equal(d.mode, "SOLO_BROKER");
  assert.equal(d.selected.agent_id, SOLO_BROKER_AGENT_ID);
  assert.equal(d.selected.phone_number, "+15550102000");
});

test("selectHandoff: undefined roster is treated as empty (solo fallback)", () => {
  const d = selectHandoff({ agents: undefined, teamMeta: SOLO_META, pointer: 0 });
  assert.equal(d.mode, "SOLO_BROKER");
});

test("selectHandoff: empty roster + no broker contact → UNROUTABLE (fail loud)", () => {
  const d = selectHandoff({ agents: [], teamMeta: { team_id: "t1" }, pointer: 0 });
  assert.equal(d.mode, "UNROUTABLE");
  assert.equal(d.reason, "EMPTY_ROSTER_NO_BROKER_CONTACT");
});

// ── claim URL + SMS body (AC 3: lead details + takeover/claim path) ─────────
// The link opens the one-tap claim page (code/dashboard/claim.html), served
// under the /dashboard/ prefix; the host follows APP_BASE_URL (non-prod only).
function withAppBase(value, fn) {
  const prev = process.env.APP_BASE_URL;
  if (value === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = prev;
  }
}

test("claimUrlFor: without APP_BASE_URL (prod) the link is on the prod app host, under /dashboard/claim.html", () => {
  withAppBase(undefined, () => {
    assert.equal(CLAIM_PAGE_PATH, "/dashboard/claim.html");
    assert.equal(claimUrlFor("tok"), "https://app.appointmentturn.com/dashboard/claim.html?token=tok");
  });
});

test("claimUrlFor: with APP_BASE_URL (dev) the link follows the environment", () => {
  withAppBase("https://app.dev.appointmentturn.com", () => {
    assert.equal(claimUrlFor("tok"), "https://app.dev.appointmentturn.com/dashboard/claim.html?token=tok");
  });
  withAppBase("https://app.dev.appointmentturn.com/", () => {
    assert.equal(claimUrlFor("tok"), "https://app.dev.appointmentturn.com/dashboard/claim.html?token=tok", "trailing slash does not double up");
  });
  withAppBase("", () => {
    // Empty env is NOT "unset": `??` only defaults on null/undefined. Terraform
    // never sets it empty; the test pins the contract so a change is deliberate.
    assert.equal(claimUrlFor("tok"), "/dashboard/claim.html?token=tok");
  });
});

test("claimUrlFor: explicit baseUrl wins over the env; steal flag appends &steal=1", () => {
  withAppBase("https://app.dev.appointmentturn.com", () => {
    assert.equal(claimUrlFor("tok", { baseUrl: "https://x" }), "https://x/dashboard/claim.html?token=tok");
    assert.equal(claimUrlFor("tok", { steal: true }), "https://app.dev.appointmentturn.com/dashboard/claim.html?token=tok&steal=1");
    assert.equal(claimUrlFor("tok", { steal: false }), "https://app.dev.appointmentturn.com/dashboard/claim.html?token=tok");
  });
});

test("claimUrlFor: the token is URL-encoded (JWT base64url is safe; anything else is escaped)", () => {
  withAppBase(undefined, () => {
    assert.equal(claimUrlFor("a b+c&d=e"), "https://app.appointmentturn.com/dashboard/claim.html?token=a%20b%2Bc%26d%3De");
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJsZWFkX2lkIjoiTEVBRCMrMSJ9.abc-_123";
    assert.equal(claimUrlFor(jwt), `https://app.appointmentturn.com/dashboard/claim.html?token=${jwt}`);
    const u = new URL(claimUrlFor(jwt, { steal: true }));
    assert.equal(u.searchParams.get("token"), jwt);
    assert.equal(u.searchParams.get("steal"), "1");
    assert.equal(u.pathname, CLAIM_PAGE_PATH);
  });
});

test("claimUrlFor: no caller keeps a hardcoded claim URL (routing index uses the helper)", () => {
  const routing = readFileSync(new URL("../lambda_src/routing/index.mjs", import.meta.url), "utf8");
  assert.equal(routing.includes("appointmentturn.com/claim"), false, "hardcoded claim URL in routing/index.mjs");
  assert.ok(/claimUrlFor\(stealToken, \{ steal: true \}\)/.test(routing), "red-zone blast uses claimUrlFor with steal");
  assert.ok(/claimUrlFor\(claimToken\)/.test(routing), "dispatch uses claimUrlFor");
});

test("buildClaimSms: byte-identical to the historical inline body", () => {
  assert.equal(
    buildClaimSms({ name: "Jane Doe", property_address: "12 Oak St" }, "https://x/claim?token=t"),
    "🔔 Hot lead: Jane Doe is interested in 12 Oak St. Tap to claim (3 min window): https://x/claim?token=t",
  );
});

test("buildClaimSms: falls back for missing lead fields, always includes claim URL", () => {
  const url = claimUrlFor("tok");
  const body = buildClaimSms({}, url);
  assert.ok(body.includes("New lead"));
  assert.ok(body.includes("a property"));
  assert.ok(body.includes(url));
});

// ── buildClaimSms: explicit-request next step ───────────────────────────────
const LEAD = { name: "Jane Doe", property_address: "12 Oak St" };
const CLAIM_URL = "https://x/claim?token=t";
const LEGACY = "🔔 Hot lead: Jane Doe is interested in 12 Oak St. Tap to claim (3 min window): https://x/claim?token=t";

test("buildClaimSms: nextStep is appended after the property sentence, before the claim link", () => {
  assert.equal(
    buildClaimSms(LEAD, CLAIM_URL, { nextStep: "wants a showing today" }),
    "🔔 Hot lead: Jane Doe is interested in 12 Oak St. Asked for: wants a showing today. Tap to claim (3 min window): https://x/claim?token=t",
  );
});

test("buildClaimSms: no options / empty options / undefined nextStep → byte-identical legacy body", () => {
  assert.equal(buildClaimSms(LEAD, CLAIM_URL), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, {}), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: undefined }), LEGACY);
});

test("buildClaimSms: null, empty, whitespace-only and non-string nextStep are ignored", () => {
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: null }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: "" }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: "   \n " }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: 42 }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: { text: "x" } }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: ["x"] }), LEGACY);
});

test("buildClaimSms: the literal \"unknown\" next step is not announced to the agent", () => {
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: "unknown" }), LEGACY);
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: " Unknown. " }), LEGACY);
});

test("buildClaimSms: trailing period / whitespace / newlines in nextStep are normalized to one sentence", () => {
  const body = buildClaimSms(LEAD, CLAIM_URL, { nextStep: "  wants a\ncall   tomorrow morning... \n" });
  assert.ok(body.includes("Asked for: wants a call tomorrow morning. Tap to claim"), body);
  assert.ok(!body.includes("\n"));
  assert.ok(!body.includes(".."));
});

test("buildClaimSms: a very long nextStep is capped at CLAIM_SMS_NEXT_STEP_MAX with an ellipsis", () => {
  assert.equal(CLAIM_SMS_NEXT_STEP_MAX, 120);
  const long = "wants to see the house, the garage, the garden, the basement, the attic, the shed, the pool, the neighbours and the school run route before deciding anything at all";
  assert.ok(long.length > CLAIM_SMS_NEXT_STEP_MAX);
  const body = buildClaimSms(LEAD, CLAIM_URL, { nextStep: long });
  const m = /Asked for: (.*)\. Tap to claim/.exec(body);
  assert.ok(m, body);
  assert.equal(m[1].length, CLAIM_SMS_NEXT_STEP_MAX);
  assert.ok(m[1].endsWith("…"));
  assert.ok(m[1].startsWith("wants to see the house"));
  assert.ok(body.endsWith(`Tap to claim (3 min window): ${CLAIM_URL}`)); // the link is never truncated
});

test("buildClaimSms: a nextStep of exactly the cap length is kept whole", () => {
  const exact = "y".repeat(CLAIM_SMS_NEXT_STEP_MAX);
  const body = buildClaimSms(LEAD, CLAIM_URL, { nextStep: exact });
  assert.ok(body.includes(`Asked for: ${exact}. Tap`));
  assert.ok(!body.includes("…"));
});

test("buildClaimSms: nextStep combined with missing lead fields still falls back and keeps the URL", () => {
  const body = buildClaimSms({}, CLAIM_URL, { nextStep: "call me" });
  assert.equal(body, `🔔 Hot lead: New lead is interested in a property. Asked for: call me. Tap to claim (3 min window): ${CLAIM_URL}`);
});

// ── parseQualification (routing copy) + nextStepFrom ────────────────────────
test("parseQualification: routing copy is byte-identical to the crm_sync copy (drift guard)", () => {
  assert.equal(parseQualification.toString(), crmParseQualification.toString());
});

test("parseQualification: accepts the explicit-request shape (unknowns + next_step) and the legacy 5-point shape", () => {
  const explicit = parseQualification('Sure!\nQUALIFICATION_COMPLETE: {"timeline":"unknown","price_range":"unknown","pre_approved":"unknown","living_situation":"unknown","motivation":"unknown","is_hot":true,"next_step":"wants a showing today"}');
  assert.equal(explicit.next_step, "wants a showing today");
  assert.equal(explicit.pre_approved, "unknown");
  assert.equal(explicit.is_hot, true);
  const legacy = parseQualification('QUALIFICATION_COMPLETE: {"timeline":"3 months","is_hot":false}');
  assert.equal(legacy.timeline, "3 months");
  assert.equal("next_step" in legacy, false);
});

test("parseQualification: null / no marker / malformed JSON → null", () => {
  assert.equal(parseQualification(null), null);
  assert.equal(parseQualification(undefined), null);
  assert.equal(parseQualification(""), null);
  assert.equal(parseQualification("just chatting"), null);
  assert.equal(parseQualification("QUALIFICATION_COMPLETE: {not json}"), null);
});

test("nextStepFrom: returns the next_step string from a raw AI turn, null otherwise", () => {
  assert.equal(nextStepFrom('Great.\nQUALIFICATION_COMPLETE: {"is_hot":true,"next_step":"wants a call tonight"}'), "wants a call tonight");
  assert.equal(nextStepFrom('QUALIFICATION_COMPLETE: {"is_hot":true}'), null);          // legacy payload
  assert.equal(nextStepFrom('QUALIFICATION_COMPLETE: {"next_step":null}'), null);        // explicit null
  assert.equal(nextStepFrom('QUALIFICATION_COMPLETE: {"next_step":7}'), null);           // wrong type
  assert.equal(nextStepFrom('QUALIFICATION_COMPLETE: {broken'), null);                   // malformed
  assert.equal(nextStepFrom("no marker at all"), null);
  assert.equal(nextStepFrom(undefined), null);                                            // routing event without aiText
  assert.equal(nextStepFrom(null), null);
  assert.equal(nextStepFrom({ aiText: "x" }), null);                                      // non-string
});

test("nextStepFrom + buildClaimSms: end-to-end from the raw AI turn into the agent SMS", () => {
  const aiText = 'On it!\nQUALIFICATION_COMPLETE: {"timeline":"unknown","price_range":"unknown","pre_approved":"unknown","living_situation":"unknown","motivation":"unknown","is_hot":true,"next_step":"wants a showing today"}';
  assert.equal(
    buildClaimSms(LEAD, CLAIM_URL, { nextStep: nextStepFrom(aiText) }),
    "🔔 Hot lead: Jane Doe is interested in 12 Oak St. Asked for: wants a showing today. Tap to claim (3 min window): https://x/claim?token=t",
  );
  // "unknown" next step (5-point completion with nothing requested) → legacy body
  assert.equal(buildClaimSms(LEAD, CLAIM_URL, { nextStep: nextStepFrom('QUALIFICATION_COMPLETE: {"is_hot":true,"next_step":"unknown"}') }), LEGACY);
});

test("routing/index.mjs threads aiText → nextStepFrom → buildClaimSms (source contract)", () => {
  const src = readFileSync(new URL("../lambda_src/routing/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const \{ teamId, lead, lead_id, aiText \} = event;/);
  assert.match(src, /const nextStep = nextStepFrom\(aiText\);/);
  assert.match(src, /buildClaimSms\(lead, claimUrlFor\(claimToken\), \{ nextStep \}\)/);
});

// ── Dispatch guard: exactly one dispatch per lead ───────────────────────────
test("dispatchGuardParams: conditional single-shot marker on the LEAD row, never creates a row", () => {
  const p = dispatchGuardParams({ tableName: "tbl", teamId: "t1", leadId: "LEAD#+15551234567", nowMs: 1_000 });
  assert.deepEqual(p.Key, { PK: "TEAM#t1#LEAD", SK: "LEAD#+15551234567" });
  assert.equal(p.ConditionExpression, DISPATCH_GUARD_CONDITION);
  assert.match(p.ConditionExpression, /attribute_exists\(PK\)/);                     // no phantom leads
  assert.match(p.ConditionExpression, /attribute_not_exists\(routing_dispatched_at\)/); // once only
  assert.match(p.ConditionExpression, /routing_status = :pending/);                     // CLAIMED never re-paged
  assert.equal(p.ExpressionAttributeValues[":pending"], "PENDING");
  assert.equal(p.ExpressionAttributeValues[":now"], 1_000);
  assert.equal(p.UpdateExpression, "SET routing_dispatched_at = :now");
});
test("dispatchGuardParams: refuses incomplete input", () => {
  assert.throws(() => dispatchGuardParams({ tableName: "tbl", teamId: "t1" }), /required/);
});
test("dispatchGuardReleaseParams: removes only the marker, leaves routing_status untouched", () => {
  const p = dispatchGuardReleaseParams({ tableName: "tbl", teamId: "t1", leadId: "LEAD#+1" });
  assert.equal(p.UpdateExpression, "REMOVE routing_dispatched_at");
  assert.ok(!/routing_status/.test(p.UpdateExpression));
});

// ── Round-robin pointer compare-and-set ─────────────────────────────────────
test("pointerCasParams: advances only if the pointer is still the one we read", () => {
  const p = pointerCasParams({ tableName: "tbl", teamId: "t1", expectedPointer: 2, newPointer: 3, nowMs: 1_000 });
  assert.deepEqual(p.Key, { PK: "TEAM#t1", SK: "QUEUE#ROUND_ROBIN" });
  assert.equal(p.ConditionExpression, POINTER_CAS_CONDITION);
  assert.match(p.ConditionExpression, /pointer = :expected/);
  assert.match(p.ConditionExpression, /attribute_not_exists\(pointer\)/); // first dispatch on a fresh team
  assert.equal(p.ExpressionAttributeValues[":expected"], 2);
  assert.equal(p.ExpressionAttributeValues[":p"], 3);
  assert.ok(POINTER_CAS_MAX_ATTEMPTS >= 2);
});
test("pointerCasParams: missing pointer is treated as 0 (matches selectHandoff's default)", () => {
  const p = pointerCasParams({ tableName: "tbl", teamId: "t1", expectedPointer: undefined, newPointer: 1 });
  assert.equal(p.ExpressionAttributeValues[":expected"], 0);
});

// ── T3: qualification on the LEAD row + hot gate ─────────────────────────────
const marker = (o) => `Sure!\nQUALIFICATION_COMPLETE: ${JSON.stringify(o)}`;
test("hotFlag: booleans and boolean-ish strings; unknown / junk → null", () => {
  assert.equal(hotFlag(true), true); assert.equal(hotFlag(false), false);
  assert.equal(hotFlag("true"), true); assert.equal(hotFlag(" Yes "), true);
  assert.equal(hotFlag("false"), false); assert.equal(hotFlag("no"), false);
  for (const v of ["unknown", "", null, undefined, 1, {}, "maybe"]) assert.equal(hotFlag(v), null, String(v));
});
test("sanitizeQualification: known keys only, strings trimmed/collapsed/capped, booleans kept, junk dropped, non-object → null", () => {
  const q = sanitizeQualification({ timeline: "  30\n days ", pre_approved: true, is_hot: "true", next_step: "", motivation: null, price_range: 400000, evil: "x", living_situation: { a: 1 } });
  assert.deepEqual(q, { timeline: "30 days", price_range: 400000, pre_approved: true, is_hot: "true" });
  assert.equal(sanitizeQualification({ timeline: "x".repeat(QUALIFICATION_VALUE_MAX + 50) }).timeline.length, QUALIFICATION_VALUE_MAX);
  assert.deepEqual(sanitizeQualification({}), {});
  for (const v of [null, undefined, "str", 7, ["a"]]) assert.equal(sanitizeQualification(v), null, String(v));
  assert.deepEqual([...QUALIFICATION_FIELDS], ["timeline", "price_range", "pre_approved", "living_situation", "motivation", "is_hot", "next_step"]);
});
test("hotDecision: is_hot true → page; explicit next step → page even with is_hot false; explicit false + no step → hold", () => {
  assert.equal(hotDecision(marker({ is_hot: true, next_step: "unknown" })).reason, "is_hot_true");
  assert.equal(hotDecision(marker({ is_hot: "yes" })).hot, true);
  const req = hotDecision(marker({ is_hot: false, next_step: "wants a showing" }));
  assert.equal(req.hot, true); assert.equal(req.reason, "explicit_request");
  const cold = hotDecision(marker({ timeline: "12 months", is_hot: false, next_step: "unknown" }));
  assert.equal(cold.hot, false); assert.equal(cold.reason, "not_hot"); assert.equal(cold.qualification.timeline, "12 months");
  assert.equal(hotDecision(marker({ is_hot: "false", next_step: "   " })).hot, false, "blank next step is no request");
  assert.equal(hotDecision(marker({ is_hot: "no", next_step: "." })).hot, false, "a lone period normalizes to nothing");
});
test("hotDecision fails toward the agent: missing/unknown is_hot, unparseable JSON, no marker, non-string input all page", () => {
  assert.deepEqual(hotDecision(marker({ timeline: "60 days" })).reason, "is_hot_missing");
  assert.equal(hotDecision(marker({ is_hot: "unknown", next_step: "unknown" })).reason, "is_hot_missing");
  for (const t of ["QUALIFICATION_COMPLETE: {nope", "no marker here", "", null, undefined, 42, { is_hot: false }]) {
    const d = hotDecision(t);
    assert.equal(d.hot, true, String(t)); assert.equal(d.reason, "unparseable"); assert.equal(d.qualification, null);
  }
  assert.equal(hotDecision("QUALIFICATION_COMPLETE: [1,2]").reason, "unparseable", "an array payload is not a qualification");
});
test("qualificationUpdateParams: never mints a row, stores the sanitized map + normalized is_hot + ISO timestamp, bumps the count", () => {
  const nowMs = Date.UTC(2026, 9, 19, 12, 0, 0);
  const p = qualificationUpdateParams({ tableName: "t", teamId: "TEAM-a", leadId: "LEAD#+15125550199", qualification: { timeline: " 30 days ", is_hot: "yes", evil: 1 }, nowMs });
  assert.deepEqual(p.Key, { PK: "TEAM#TEAM-a#LEAD", SK: "LEAD#+15125550199" });
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.equal(evalCondition(p.ConditionExpression, undefined, undefined, p.ExpressionAttributeValues), false, "missing row → refused");
  const existing = { PK: p.Key.PK, SK: p.Key.SK, routing_status: "PENDING", qualification_count: 1 };
  assert.equal(evalCondition(p.ConditionExpression, existing, undefined, p.ExpressionAttributeValues), true);
  const after = applyUpdate(p.UpdateExpression, existing, undefined, p.ExpressionAttributeValues);
  assert.deepEqual(after.qualification, { timeline: "30 days", is_hot: "yes" });
  assert.equal(after.is_hot, true); assert.equal(after.qualified_at, "2026-10-19T12:00:00.000Z"); assert.equal(after.updated_at, after.qualified_at);
  assert.equal(after.qualification_count, 2); assert.equal(after.routing_status, "PENDING", "the state machine is untouched");
  assert.equal(applyUpdate(p.UpdateExpression, { ...existing, qualification_count: undefined }, undefined, p.ExpressionAttributeValues).qualification_count, 1);
  const noFlag = qualificationUpdateParams({ tableName: "t", teamId: "TEAM-a", leadId: "LEAD#+1", qualification: { timeline: "x" } });
  assert.equal(noFlag.ExpressionAttributeValues[":h"], null, "legacy payload stores is_hot null, not false");
});
test("qualificationUpdateParams refuses incomplete input and an empty / non-object qualification", () => {
  assert.throws(() => qualificationUpdateParams({ teamId: "T", leadId: "L", qualification: { is_hot: true } }), /required/);
  assert.throws(() => qualificationUpdateParams({ tableName: "t", teamId: "T", leadId: "L", qualification: null }), /qualification required/);
  assert.throws(() => qualificationUpdateParams({ tableName: "t", teamId: "T", leadId: "L", qualification: "QUALIFICATION_COMPLETE: {}" }), /qualification required/);
});
test("routing/index.mjs persists before the dispatch guard and holds non-hot leads (source contract)", () => {
  const src = readFileSync(new URL("../lambda_src/routing/index.mjs", import.meta.url), "utf8");
  const persist = src.indexOf("qualificationUpdateParams({ tableName: process.env.TABLE_NAME, teamId, leadId, qualification: decision.qualification })");
  const hold    = src.indexOf('return { ok: true, skipped: "not_hot" };');
  const guard   = src.indexOf("dispatchGuardParams({ tableName: process.env.TABLE_NAME, teamId, leadId })");
  assert.ok(persist > 0 && hold > persist && guard > hold, "order: persist → hold → dispatch guard");
  assert.match(src, /ROUTING_QUAL_PERSIST_FAIL/); assert.match(src, /ROUTING_QUAL_LEAD_MISSING/); assert.match(src, /ROUTING_SKIP_NOT_HOT/);
});
