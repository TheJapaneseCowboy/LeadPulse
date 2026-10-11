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
  DISPATCH_GUARD_CONDITION, dispatchGuardParams, dispatchGuardReleaseParams,
  POINTER_CAS_CONDITION, POINTER_CAS_MAX_ATTEMPTS, pointerCasParams,
} from "../lambda_src/routing/handoff.mjs";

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
