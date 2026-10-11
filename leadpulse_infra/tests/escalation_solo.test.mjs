import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SOLO_BROKER_AGENT_ID,
  isSoloBrokerAgent,
  toE164,
  brokerRenotifyTarget,
  timeoutDecision,
  buildSoloRenotifySms,
  CLAIM_PAGE_PATH,
  claimUrlFor,
} from "../lambda_src/escalation/solo.mjs";
import {
  SOLO_BROKER_AGENT_ID as ROUTING_MARKER,
  CLAIM_PAGE_PATH as ROUTING_CLAIM_PAGE_PATH,
  claimUrlFor as routingClaimUrlFor,
} from "../lambda_src/routing/handoff.mjs";
import { claimOutcome, GHOST_WINDOW_MS } from "../lambda_src/escalation/claim_outcome.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SOLO_META = {
  PK: "TEAM#t1", SK: "METADATA", team_id: "t1", plan: "solo",
  broker_name: "Jane Broker", broker_phone: "555-010-2000",
  twilio_number: "+15559990000",
};

// ── cross-Lambda contract ────────────────────────────────────────────────────
test("SOLO_BROKER_AGENT_ID stays in sync with routing/handoff.mjs (bundling forces the duplicate)", () => {
  assert.equal(SOLO_BROKER_AGENT_ID, ROUTING_MARKER);
});

// The claim link builder is duplicated for the same reason; it must not drift.
function withAppBase(value, fn) {
  const prev = process.env.APP_BASE_URL;
  if (value === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = prev;
  }
}

test("claimUrlFor stays byte-identical to routing/handoff.mjs (source and output)", () => {
  assert.equal(CLAIM_PAGE_PATH, ROUTING_CLAIM_PAGE_PATH);
  assert.equal(claimUrlFor.toString(), routingClaimUrlFor.toString(), "helper source drifted between escalation and routing");
  for (const base of [undefined, "https://app.dev.appointmentturn.com", "https://app.dev.appointmentturn.com/"]) {
    withAppBase(base, () => {
      for (const [tok, opts] of [["tok", {}], ["a b+c", { steal: true }], ["x.y.z-_", { steal: false }]]) {
        assert.equal(claimUrlFor(tok, opts), routingClaimUrlFor(tok, opts), `${base} ${tok} ${JSON.stringify(opts)}`);
      }
    });
  }
});

test("claimUrlFor (escalation): prod default without env, env base in dev, steal flag, encoding", () => {
  withAppBase(undefined, () => {
    assert.equal(claimUrlFor("tok"), "https://app.appointmentturn.com/dashboard/claim.html?token=tok");
    assert.equal(claimUrlFor("tok", { steal: true }), "https://app.appointmentturn.com/dashboard/claim.html?token=tok&steal=1");
    assert.equal(claimUrlFor("a b&c"), "https://app.appointmentturn.com/dashboard/claim.html?token=a%20b%26c");
  });
  withAppBase("https://app.dev.appointmentturn.com", () => {
    assert.equal(claimUrlFor("tok", { steal: true }), "https://app.dev.appointmentturn.com/dashboard/claim.html?token=tok&steal=1");
  });
});

test("escalation/index.mjs builds both links with claimUrlFor — no hardcoded claim URL remains", () => {
  const src = readFileSync(new URL("../lambda_src/escalation/index.mjs", import.meta.url), "utf8");
  assert.equal(src.includes("appointmentturn.com/claim"), false, "hardcoded claim URL in escalation/index.mjs");
  assert.ok(/claimUrlFor\(stealToken, \{ steal: true \}\)/.test(src), "failover blast uses the steal link");
  assert.ok(/claimUrlFor\(claimToken\)/.test(src), "solo re-notify uses the plain claim link");
  assert.ok(/import \{[^}]*claimUrlFor[^}]*\} from "\.\/solo\.mjs"/.test(src), "imported from its own copy, not across zips");
});

test("isSoloBrokerAgent: only the marker matches (not subs, not FAILOVER)", () => {
  assert.equal(isSoloBrokerAgent(SOLO_BROKER_AGENT_ID), true);
  assert.equal(isSoloBrokerAgent("c0gn1t0-sub-uuid"), false);
  assert.equal(isSoloBrokerAgent("FAILOVER"), false);
  assert.equal(isSoloBrokerAgent(undefined), false);
});

// ── E.164 (same algorithm as routing) ────────────────────────────────────────
test("toE164: matches the routing-side normalization for common US inputs", () => {
  assert.equal(toE164("555-010-2000"), "+15550102000");
  assert.equal(toE164("+15550102000"), "+15550102000");
  assert.equal(toE164(""), "");
});

// ── broker re-notify target ──────────────────────────────────────────────────
test("brokerRenotifyTarget: E.164 phone + name from METADATA", () => {
  assert.deepEqual(brokerRenotifyTarget(SOLO_META), {
    phone_number: "+15550102000",
    name: "Jane Broker",
  });
});

test("brokerRenotifyTarget: null when METADATA has no usable phone", () => {
  assert.equal(brokerRenotifyTarget(null), null);
  assert.equal(brokerRenotifyTarget({ broker_name: "X" }), null);
});

// ── timeout decision ─────────────────────────────────────────────────────────
test("timeoutDecision: roster agent timeout keeps -1 penalty + failover blast (unchanged)", () => {
  const d = timeoutDecision({ agentId: "real-agent-sub", teamMeta: SOLO_META });
  assert.deepEqual(d, { penalize: true, action: "FAILOVER_BLAST" });
});

test("timeoutDecision: solo broker timeout → NO LPP write (no phantom AGENT row), re-notify broker", () => {
  const d = timeoutDecision({ agentId: SOLO_BROKER_AGENT_ID, teamMeta: SOLO_META });
  assert.equal(d.penalize, false);
  assert.equal(d.action, "RENOTIFY_BROKER");
  assert.equal(d.broker.phone_number, "+15550102000");
});

test("timeoutDecision: solo broker timeout without broker contact → NONE, still no penalty", () => {
  const d = timeoutDecision({ agentId: SOLO_BROKER_AGENT_ID, teamMeta: { team_id: "t1" } });
  assert.equal(d.penalize, false);
  assert.equal(d.action, "NONE");
  assert.equal(d.reason, "NO_BROKER_CONTACT");
});

// ── reminder SMS body (AC 3: lead details + claim path) ─────────────────────
test("buildSoloRenotifySms: includes lead details and the claim link", () => {
  const body = buildSoloRenotifySms(
    { name: "Sam Seller", property_address: "9 Elm Ave" },
    "https://app.appointmentturn.com/claim?token=tok",
  );
  assert.ok(body.includes("Sam Seller"));
  assert.ok(body.includes("9 Elm Ave"));
  assert.ok(body.includes("https://app.appointmentturn.com/claim?token=tok"));
});

test("buildSoloRenotifySms: falls back gracefully for missing lead fields", () => {
  const body = buildSoloRenotifySms(undefined, "https://x/claim?token=t");
  assert.ok(body.includes("A lead"));
  assert.ok(body.includes("a property"));
  assert.ok(body.includes("https://x/claim?token=t"));
});

// ── CLAIMED resolution: ghost-call penalty only where a call log can exist ───
// `call_logged_at` is written solely by the dev simulator. A real tenant has no
// call-logging source, so "no log" must not score −3 (it sank every real agent
// below the 4.0 routing floor after one claim).
const CLAIMED_AT = Date.UTC(2026, 9, 1, 12, 0, 0);
const IN_WINDOW  = CLAIMED_AT + 3 * 60 * 1000;
const LATE       = CLAIMED_AT + GHOST_WINDOW_MS + 1;

test("GHOST_WINDOW_MS is the pre-existing five-minute window", () => {
  assert.equal(GHOST_WINDOW_MS, 5 * 60 * 1000);
});

test("claimOutcome: call logged inside the window → +1 CLAIM_SUCCESS for any tenant", () => {
  for (const simulated of [true, false, undefined]) {
    const o = claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: IN_WINDOW, simulated });
    assert.equal(o.event, "CLAIM_SUCCESS", `simulated=${simulated}`);
    assert.equal(o.delta, 1);
    assert.equal(o.level, "INFO");
  }
});

test("claimOutcome: call logged exactly at the window edge still counts; one ms later does not", () => {
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: CLAIMED_AT + GHOST_WINDOW_MS, simulated: true }).delta, 1);
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: LATE, simulated: true }).delta, -3);
});

test("claimOutcome: simulated tenant, call logged late → −3 GHOST_SNATCH (unchanged)", () => {
  const o = claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: LATE, simulated: true });
  assert.deepEqual(o, { event: "GHOST_SNATCH", delta: -3, level: "WARN" });
});

test("claimOutcome: simulated tenant, no call log → −3 GHOST_SNATCH (unchanged)", () => {
  for (const callLoggedAt of [undefined, null, 0, "", NaN]) {
    const o = claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt, simulated: true });
    assert.equal(o.event, "GHOST_SNATCH", `callLoggedAt=${String(callLoggedAt)}`);
    assert.equal(o.delta, -3);
  }
});

test("claimOutcome: real tenant, no call log → CLAIM_UNVERIFIED, delta 0 (score untouched)", () => {
  for (const callLoggedAt of [undefined, null, 0]) {
    const o = claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt, simulated: false });
    assert.deepEqual(o, { event: "CLAIM_UNVERIFIED", delta: 0, level: "INFO" }, `callLoggedAt=${String(callLoggedAt)}`);
  }
});

test("claimOutcome: real tenant, late call log → CLAIM_UNVERIFIED, never a penalty", () => {
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: LATE, simulated: false }).delta, 0);
});

test("claimOutcome: only a literal `true` counts as simulated (negative cases)", () => {
  for (const simulated of [undefined, null, false, "true", 1, "yes"]) {
    const o = claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: undefined, simulated });
    assert.equal(o.event, "CLAIM_UNVERIFIED", `simulated=${String(simulated)}`);
    assert.equal(o.delta, 0);
  }
});

test("claimOutcome: missing claimedAt — real tenant unverified; simulated keeps the old ghost result", () => {
  // Real: nothing to compare against → no penalty, no bonus.
  assert.equal(claimOutcome({ claimedAt: undefined, callLoggedAt: IN_WINDOW, simulated: false }).delta, 0);
  assert.equal(claimOutcome({ claimedAt: undefined, callLoggedAt: undefined, simulated: false }).delta, 0);
  // Simulated: the old handler defaulted claimed_at to 0 → any real timestamp is "late".
  assert.equal(claimOutcome({ claimedAt: undefined, callLoggedAt: IN_WINDOW, simulated: true }).delta, -3);
  assert.equal(claimOutcome({ claimedAt: null, callLoggedAt: undefined, simulated: true }).delta, -3);
});

test("claimOutcome: undefined / empty input never throws and never writes", () => {
  assert.equal(claimOutcome().delta, 0);
  assert.equal(claimOutcome(undefined).event, "CLAIM_UNVERIFIED");
  assert.equal(claimOutcome({}).event, "CLAIM_UNVERIFIED");
  assert.equal(claimOutcome({ claimedAt: null, callLoggedAt: null, simulated: null }).delta, 0);
});

test("claimOutcome: numeric strings are accepted; garbage timestamps read as missing", () => {
  assert.equal(claimOutcome({ claimedAt: String(CLAIMED_AT), callLoggedAt: String(IN_WINDOW), simulated: false }).delta, 1);
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: "soon", simulated: false }).delta, 0);
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: "soon", simulated: true }).delta, -3);
  assert.equal(claimOutcome({ claimedAt: CLAIMED_AT, callLoggedAt: -5, simulated: true }).delta, -3);
});

test("claimOutcome: delta is always one of {+1, −3, 0} and each event maps to one delta", () => {
  const seen = new Map();
  for (const simulated of [true, false])
    for (const callLoggedAt of [undefined, IN_WINDOW, LATE])
      for (const claimedAt of [undefined, CLAIMED_AT]) {
        const o = claimOutcome({ claimedAt, callLoggedAt, simulated });
        assert.ok([1, -3, 0].includes(o.delta));
        if (seen.has(o.event)) assert.equal(seen.get(o.event), o.delta, o.event);
        seen.set(o.event, o.delta);
      }
  assert.deepEqual([...seen.entries()].sort(), [["CLAIM_SUCCESS", 1], ["CLAIM_UNVERIFIED", 0], ["GHOST_SNATCH", -3]]);
});

// ── wiring contract: the handler uses the pure decision and only writes LPP on a non-zero delta ──
test("escalation/index.mjs: CLAIMED branch reads METADATA.simulated and gates the LPP write on delta", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../lambda_src/escalation/index.mjs"), "utf8");
  assert.ok(src.includes('from "./claim_outcome.mjs"'), "claim_outcome not imported");
  assert.ok(src.includes("simulated:    isSimulatedTeam(teamRes.Item)"), "simulated flag not read from METADATA");
  assert.ok(src.includes("if (outcome.delta !== 0) await writeLPPEvent(teamId, agentId, outcome.delta, outcome.event, leadId);"), "LPP write not gated on delta");
  assert.equal(src.includes('"GHOST_SNATCH", leadId'), false, "inline GHOST_SNATCH write still present");
});
