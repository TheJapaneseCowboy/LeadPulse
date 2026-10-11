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
