import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SOLO_BROKER_AGENT_ID,
  isSoloBrokerAgent,
  toE164,
  brokerRenotifyTarget,
  timeoutDecision,
  buildSoloRenotifySms,
} from "../lambda_src/escalation/solo.mjs";
import { SOLO_BROKER_AGENT_ID as ROUTING_MARKER } from "../lambda_src/routing/handoff.mjs";

const SOLO_META = {
  PK: "TEAM#t1", SK: "METADATA", team_id: "t1", plan: "solo",
  broker_name: "Jane Broker", broker_phone: "555-010-2000",
  twilio_number: "+15559990000",
};

// ── cross-Lambda contract ────────────────────────────────────────────────────
test("SOLO_BROKER_AGENT_ID stays in sync with routing/handoff.mjs (bundling forces the duplicate)", () => {
  assert.equal(SOLO_BROKER_AGENT_ID, ROUTING_MARKER);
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
