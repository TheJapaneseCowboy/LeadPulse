import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConsentRecord } from "../lambda_src/fub_lead_worker/consent.mjs";

test("record captures agent / source / time provenance; omits absent fields", () => {
  const r = buildConsentRecord({
    teamId: "t1", leadId: "LEAD#+1555", phone: "+1555", source: "Zillow",
    basis: "inbound_inquiry", eventRef: 999, nowMs: 1_000_000,
  });
  assert.equal(r.PK, "TEAM#t1");
  assert.equal(r.SK, "+1555#1000000");
  assert.equal(r.agent_id, "t1");                         // V1: account = agent
  assert.equal(r.agent_key, "TEAM#t1#AGENT#t1");
  assert.equal(r.source, "Zillow");
  assert.equal(r.source_key, "TEAM#t1#SRC#zillow");       // lowercased for the GSI
  assert.equal(r.consent_basis, "inbound_inquiry");
  assert.equal(r.agent_attested, true);
  assert.equal(r.inbound_event_ref, "999");
  assert.equal(r.recorded_ms, 1_000_000);
  assert.equal(r.recorded_at, new Date(1_000_000).toISOString());
  assert.equal("verbatim_consent" in r, false);
  assert.equal("consent_ip" in r, false);
});

test("explicit agentId + verbatim/IP/URL when present", () => {
  const r = buildConsentRecord({
    teamId: "t", agentId: "ag9", leadId: "L", phone: "+1", source: "website",
    verbatim: "I agree to receive texts", ip: "203.0.113.7", url: "https://x/y", nowMs: 5,
  });
  assert.equal(r.agent_id, "ag9");
  assert.equal(r.agent_key, "TEAM#t#AGENT#ag9");
  assert.equal(r.verbatim_consent, "I agree to receive texts");
  assert.equal(r.consent_ip, "203.0.113.7");
  assert.equal(r.consent_url, "https://x/y");
});

test("defaults: unknown source, attested true, ~5y TTL", () => {
  const r = buildConsentRecord({ teamId: "t", leadId: "L", phone: "+1", nowMs: 0 });
  assert.equal(r.source, "unknown");
  assert.equal(r.source_key, "TEAM#t#SRC#unknown");
  assert.equal(r.agent_attested, true);
  assert.equal(r.consent_basis, "inbound_inquiry");
  assert.equal(r.expires_at, 157_680_000);
});

test("FUB evidence: provider_source and intake_rule persisted when given; absent otherwise", () => {
  const r = buildConsentRecord({
    teamId: "t", leadId: "L", phone: "+1", source: "Zillow", basis: "fub_inbound_inquiry", eventRef: 7,
    providerSource: "Zillow", intakeRule: { kind: "source", value: "zillow" }, nowMs: 9,
  });
  assert.equal(r.provider_source, "Zillow");
  assert.equal(r.intake_rule, "source:zillow");
  assert.equal(r.inbound_event_ref, "7");
  assert.equal(r.consent_basis, "fub_inbound_inquiry");   // the label does not change the basis
  const bare = buildConsentRecord({ teamId: "t", leadId: "L", phone: "+1", source: "website", nowMs: 9 });
  assert.equal("provider_source" in bare, false);
  assert.equal("intake_rule" in bare, false);
});
test("FUB evidence: blank provider source and a null/partial rule are not written", () => {
  const r = buildConsentRecord({ teamId: "t", leadId: "L", phone: "+1", source: "x", providerSource: "  ", intakeRule: { kind: "tag" }, nowMs: 9 });
  assert.equal("provider_source" in r, false);
  assert.equal("intake_rule" in r, false);
  const r2 = buildConsentRecord({ teamId: "t", leadId: "L", phone: "+1", source: "x", intakeRule: null, nowMs: 9 });
  assert.equal("intake_rule" in r2, false);
});
