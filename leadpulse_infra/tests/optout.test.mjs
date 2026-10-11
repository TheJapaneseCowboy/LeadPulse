import { test } from "node:test";
import assert from "node:assert/strict";
import { isOptOut, isOptIn, firstKeyword } from "../lambda_src/ingest/optout.mjs";
import { resubscribeEvidenceItem } from "../lambda_src/ingest/security.mjs";

test("isOptOut: recognizes stop-family keywords", () => {
  for (const w of ["STOP", "stop", "Stop.", "UNSUBSCRIBE", "cancel", "END", "quit", "stopall"]) {
    assert.equal(isOptOut(w), true, w);
  }
});
test("isOptOut: matches a leading keyword, ignores mid-sentence", () => {
  assert.equal(isOptOut("stop texting me"), true);   // first word
  assert.equal(isOptOut("please stop"), false);      // not first word
  assert.equal(isOptOut("I want a stop sign"), false);
  assert.equal(isOptOut("yes"), false);
  assert.equal(isOptOut(""), false);
  assert.equal(isOptOut(undefined), false);
});

test("isOptIn: recognizes start-family keywords", () => {
  assert.equal(isOptIn("START"), true);
  assert.equal(isOptIn("unstop"), true);
  assert.equal(isOptIn("yes"), true);
});
test("isOptIn: not triggered by normal words", () => {
  assert.equal(isOptIn("stop"), false);
  assert.equal(isOptIn("starting next week"), false); // "starting" ≠ "start"
  assert.equal(isOptIn("no thanks"), false);
});

// ── REVOKE (the legal page lists it; the code must honour it) ────────────────
test("isOptOut: REVOKE family — bare, punctuated, and as the first word", () => {
  assert.equal(isOptOut("revoke"), true);
  assert.equal(isOptOut("REVOKE."), true);
  assert.equal(isOptOut("Revoke me"), true);        // first word
  assert.equal(isOptOut("  revoke!!  "), true);     // whitespace + punctuation stripped
});
test("isOptOut: OPT-OUT with the hyphen normalizes to optout", () => {
  assert.equal(isOptOut("opt-out"), true);
  assert.equal(isOptOut("OPT-OUT"), true);
  assert.equal(isOptOut("Opt-out please"), true);
  assert.equal(firstKeyword("OPT-OUT!"), "optout");
});
test("isOptOut: keyword later in the sentence is NOT an opt-out (semantics preserved)", () => {
  assert.equal(isOptOut("please stop"), false);
  assert.equal(isOptOut("please revoke"), false);
  assert.equal(isOptOut("I revoke nothing"), false);
  assert.equal(isOptOut("revoked"), false);         // "revoked" ≠ "revoke"
});
test("isOptOut / isOptIn / firstKeyword: empty, null, undefined and non-string input never match and never throw", () => {
  for (const v of ["", "   ", null, undefined, 0, 42, false, true, {}, [], () => {}]) {
    assert.equal(isOptOut(v), false, String(v));
    assert.equal(isOptIn(v), false, String(v));
    assert.doesNotThrow(() => firstKeyword(v), String(v));
  }
  assert.equal(firstKeyword(""), "");
  assert.equal(firstKeyword(null), "");
  assert.equal(firstKeyword(undefined), "");
  assert.equal(firstKeyword(123), "");               // digits stripped → ""
  assert.equal(firstKeyword(["stop"]), "stop");      // String([..]) → "stop"; harmless, documented
});

// ── Resubscribe evidence row (consent-table shape; written when START clears a STOP)
const FULL = { teamId: "t1", phone: "+15551234567", body: "START", sid: "SM0123456789abcdef", nowMs: 1_700_000_000_000 };

test("resubscribeEvidenceItem: full input → consent-table row keyed on the lead, with keyword + sid proof", () => {
  const r = resubscribeEvidenceItem(FULL);
  assert.equal(r.PK, "TEAM#t1");
  assert.equal(r.SK, "+15551234567#1700000000000");
  assert.equal(r.team_id, "t1");
  assert.equal(r.phone, "+15551234567");
  assert.equal(r.lead_id, "LEAD#+15551234567");
  assert.equal(r.source, "sms_keyword");
  assert.equal(r.source_key, "TEAM#t1#SRC#sms_keyword");
  assert.equal(r.channel, "sms");
  assert.equal(r.consent_basis, "sms_resubscribe");
  assert.equal(r.keyword, "start");
  assert.equal(r.verbatim_consent, "START");
  assert.equal(r.inbound_event_ref, "SM0123456789abcdef");
  assert.equal(r.agent_attested, false);             // the lead gave this consent, not the agent
  assert.equal(r.recorded_ms, 1_700_000_000_000);
  assert.equal(r.recorded_at, "2023-11-14T22:13:20.000Z");
  assert.equal(r.expires_at, 1_700_000_000 + 157_680_000);
  assert.equal(r.agent_key, "TEAM#t1#AGENT#t1");
});
test("resubscribeEvidenceItem: shape — exactly the consent-record keys plus `keyword`, no undefineds", () => {
  const r = resubscribeEvidenceItem(FULL);
  assert.deepEqual(Object.keys(r).sort(), [
    "PK", "SK", "agent_attested", "agent_id", "agent_key", "channel", "consent_basis", "expires_at",
    "inbound_event_ref", "keyword", "lead_id", "phone", "recorded_at", "recorded_ms", "source", "source_key",
    "team_id", "verbatim_consent",
  ]);
  for (const [k, v] of Object.entries(r)) assert.notEqual(v, undefined, k);
});
test("resubscribeEvidenceItem: keyword normalized; verbatim keeps the lead's text (trimmed)", () => {
  const r = resubscribeEvidenceItem({ ...FULL, body: "  Unstop!! I changed my mind  " });
  assert.equal(r.keyword, "unstop");
  assert.equal(r.verbatim_consent, "Unstop!! I changed my mind");
  assert.equal(resubscribeEvidenceItem({ ...FULL, body: "yes" }).keyword, "yes");
});
test("resubscribeEvidenceItem: missing sid → no inbound_event_ref, row still valid", () => {
  for (const sid of [undefined, null, ""]) {
    const r = resubscribeEvidenceItem({ ...FULL, sid });
    assert.equal("inbound_event_ref" in r, false, String(sid));
    assert.equal(r.keyword, "start");
  }
  const r = resubscribeEvidenceItem({ teamId: "t1", phone: "+1555", body: "start" }); // sid omitted entirely
  assert.equal("inbound_event_ref" in r, false);
  assert.ok(Math.abs(r.recorded_ms - Date.now()) < 5_000);                             // defaults to now
});
test("resubscribeEvidenceItem: missing / non-string phone → throws (a row without a lead is not evidence)", () => {
  for (const phone of [undefined, null, "", 15551234567, {}]) {
    assert.throws(() => resubscribeEvidenceItem({ ...FULL, phone }), /phone required/, String(phone));
  }
});
test("resubscribeEvidenceItem: missing / non-string teamId → throws", () => {
  for (const teamId of [undefined, null, "", 7]) {
    assert.throws(() => resubscribeEvidenceItem({ ...FULL, teamId }), /teamId required/, String(teamId));
  }
});
test("resubscribeEvidenceItem: body that is not an opt-in keyword → throws (never fabricates consent)", () => {
  for (const body of [undefined, null, "", "stop", "hello", "starting next week", "please start"]) {
    assert.throws(() => resubscribeEvidenceItem({ ...FULL, body }), /opt-in keyword/, String(body));
  }
});
