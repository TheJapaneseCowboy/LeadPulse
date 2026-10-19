import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computeTwilioSignature, isValidTwilioSignature,
} from "../lambda_src/missed_call/signature.mjs";
import {
  classifyCall, isTextableCaller, MISSED_STATUSES, ANSWERED_STATUSES,
} from "../lambda_src/missed_call/classify.mjs";
import {
  xmlEscape, emptyTwiml, voiceGreetingTwiml,
} from "../lambda_src/missed_call/twiml.mjs";
import {
  DEFAULT_MISSED_CALL_TEMPLATE, MISSED_CALL_FALLBACK_TEXT,
  renderMissedCallText, buildMissedCallSms,
} from "../lambda_src/missed_call/template.mjs";
import {
  textBackDecision, outboxItem, callEventDedupItem,
  missedCallLeadItem, conversationTurnItem,
  MISSED_CALL_SOURCE, CONSENT_BASIS_INBOUND_CALL,
} from "../lambda_src/missed_call/records.mjs";
import { buildConsentRecord } from "../lambda_src/missed_call/consent.mjs";
import { nextFlushAtISO } from "../lambda_src/missed_call/comms.mjs";
import { numberPurchaseParams } from "../lambda_src/stripe_webhook/numbers.mjs";

// KAN-59/60/61: missed-call text-back (basic) — Twilio voice webhook signature,
// missed/answered classification, TwiML shaping, default template + disclosure,
// consent record (basis "inbound_call"), suppression + quiet-hours decision,
// SYS#OUTBOX / LEAD / CONV record contracts, and the provisioning voiceUrl change.

// ── Twilio signature (KAN-60: invalid signature → reject) ────────────────────
// Golden vector from the Twilio security docs example, cross-checked against
// twilio@6.0.2 validateRequest (returns true for exactly this input).
const SIG_URL = "https://mycompany.com/myapp.php?foo=1&bar=2";
const SIG_PARAMS = {
  CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234",
  From: "+12349013030", To: "+18005551212",
};
const SIG_TOKEN = "12345";
const SIG_GOLDEN = "0/KCTR6DLpKmkAf8muzZqo1nDgQ=";

test("signature: matches the twilio.validateRequest golden vector", () => {
  assert.equal(computeTwilioSignature(SIG_TOKEN, SIG_URL, SIG_PARAMS), SIG_GOLDEN);
  assert.equal(isValidTwilioSignature(SIG_TOKEN, SIG_GOLDEN, SIG_URL, SIG_PARAMS), true);
});
test("signature: param insertion order is irrelevant (sorted by name)", () => {
  const shuffled = { To: "+18005551212", Digits: "1234", From: "+12349013030", Caller: "+12349013030", CallSid: "CA1234567890ABCDE" };
  assert.equal(computeTwilioSignature(SIG_TOKEN, SIG_URL, shuffled), SIG_GOLDEN);
});
test("signature: tampered param / URL / wrong token → reject", () => {
  assert.equal(isValidTwilioSignature(SIG_TOKEN, SIG_GOLDEN, SIG_URL, { ...SIG_PARAMS, Digits: "9999" }), false);
  assert.equal(isValidTwilioSignature(SIG_TOKEN, SIG_GOLDEN, "https://evil.example/x", SIG_PARAMS), false);
  assert.equal(isValidTwilioSignature("wrong-token", SIG_GOLDEN, SIG_URL, SIG_PARAMS), false);
});
test("signature: missing/malformed header fails closed, never throws", () => {
  assert.equal(isValidTwilioSignature(SIG_TOKEN, "", SIG_URL, SIG_PARAMS), false);
  assert.equal(isValidTwilioSignature(SIG_TOKEN, undefined, SIG_URL, SIG_PARAMS), false);
  assert.equal(isValidTwilioSignature(SIG_TOKEN, "not-base64-at-all!", SIG_URL, SIG_PARAMS), false);
  assert.equal(isValidTwilioSignature("", SIG_GOLDEN, SIG_URL, SIG_PARAMS), false); // no token → closed
});

// ── Missed-call classification (KAN-60) ──────────────────────────────────────
test("classify: initial inbound voice request is the missed call (MVP: nothing answers the number)", () => {
  const c = classifyCall({ CallSid: "CA1", From: "+15551230000", To: "+15550001111", CallStatus: "ringing", Direction: "inbound" });
  assert.equal(c.outcome, "missed");
  assert.equal(c.reason, "unanswered_inbound");
  assert.equal(c.respondTwiml, true); // Twilio reads the body as TwiML for the live leg
});
test("classify: no-answer / busy / failed / canceled status callbacks → missed", () => {
  for (const s of ["no-answer", "busy", "failed", "canceled"]) {
    const c = classifyCall({ CallStatus: s, Direction: "inbound" });
    assert.equal(c.outcome, "missed", s);
    assert.equal(c.reason, s);
    assert.equal(c.respondTwiml, false); // status callbacks ignore the body
    assert.equal(MISSED_STATUSES.has(s), true);
  }
});
test("classify: answered call → no action", () => {
  for (const s of ["completed", "answered", "in-progress"]) {
    const c = classifyCall({ CallStatus: s, Direction: "inbound" });
    assert.equal(c.outcome, "answered", s);
    assert.equal(ANSWERED_STATUSES.has(s), true);
  }
});
test("classify: DialCallStatus is authoritative when present (V1 forwarding)", () => {
  const missed = classifyCall({ CallStatus: "in-progress", DialCallStatus: "no-answer", Direction: "inbound" });
  assert.deepEqual(missed, { outcome: "missed", reason: "dial_no-answer", respondTwiml: true });
  const taken = classifyCall({ CallStatus: "in-progress", DialCallStatus: "completed", Direction: "inbound" });
  assert.equal(taken.outcome, "answered");
});
test("classify: outbound legs never trigger a text-back; status is case-insensitive", () => {
  assert.equal(classifyCall({ CallStatus: "ringing", Direction: "outbound-api" }).outcome, "ignore");
  assert.equal(classifyCall({ CallStatus: "ringing", Direction: "outbound-dial" }).outcome, "ignore");
  assert.equal(classifyCall({ CallStatus: "No-Answer", Direction: "Inbound" }).outcome, "missed");
});
test("classify: anonymous/restricted callers are not textable, E.164 is", () => {
  assert.equal(isTextableCaller("+15551234567"), true);
  assert.equal(isTextableCaller("Anonymous"), false);
  assert.equal(isTextableCaller("Restricted"), false);
  assert.equal(isTextableCaller(""), false);
  assert.equal(isTextableCaller(undefined), false);
  assert.equal(isTextableCaller("15551234567"), false); // no leading +
});

// ── TwiML shaping (KAN-60) ───────────────────────────────────────────────────
test("twiml: greeting speaks the brokerage, says a text is coming, hangs up", () => {
  const t = voiceGreetingTwiml("Acme Realty");
  assert.match(t, /^<\?xml version="1\.0" encoding="UTF-8"\?><Response>/);
  assert.match(t, /<Say voice="alice">Thanks for calling Acme Realty\./);
  assert.match(t, /text message/);
  assert.match(t, /<Hangup\/><\/Response>$/);
});
test("twiml: missing brokerage falls back gracefully (no 'undefined')", () => {
  for (const v of [null, undefined, "", "   "]) {
    const t = voiceGreetingTwiml(v);
    assert.match(t, /Thanks for calling\./);
    assert.doesNotMatch(t, /undefined|null/);
  }
});
test("twiml: brokerage name is XML-escaped", () => {
  const t = voiceGreetingTwiml(`Weichert & Co. <Realtors> "Best"`);
  assert.match(t, /Weichert &amp; Co\. &lt;Realtors&gt; &quot;Best&quot;/);
  assert.equal(xmlEscape("a&b<c>'d\""), "a&amp;b&lt;c&gt;&apos;d&quot;");
});
test("twiml: empty response matches the ingest twilioHandler convention", () => {
  assert.equal(emptyTwiml(), "<Response></Response>");
});

// ── Default template + first-contact disclosure (KAN-61) ─────────────────────
test("template: renders the tenant's brokerage identity", () => {
  assert.equal(
    renderMissedCallText("Acme Realty"),
    "Sorry we missed your call — this is Acme Realty's assistant. How can I help with your home search?",
  );
  assert.equal(DEFAULT_MISSED_CALL_TEMPLATE.includes("{brokerage}"), true);
});
test("template: missing metadata falls back gracefully", () => {
  for (const v of [null, undefined, "", "  "]) {
    assert.equal(renderMissedCallText(v), MISSED_CALL_FALLBACK_TEXT);
    assert.doesNotMatch(renderMissedCallText(v), /undefined|null|\{brokerage\}/);
  }
});
test("template: first contact carries the opt-out disclosure (appendOptOutDisclosure)", () => {
  const sms = buildMissedCallSms({ brokerageName: "Acme Realty", isFirstContact: true });
  assert.match(sms, /this is Acme Realty's assistant/);
  assert.match(sms, /Reply STOP to opt out/i);
  assert.match(sms, /Msg & data rates may apply/i);
  // identity comes from the template — no duplicated "— Acme Realty." brand
  assert.equal(sms.match(/Acme Realty/g).length, 1);
});
test("template: non-first contact sends the bare template (no repeated disclosure)", () => {
  const sms = buildMissedCallSms({ brokerageName: "Acme Realty", isFirstContact: false });
  assert.equal(sms, renderMissedCallText("Acme Realty"));
  assert.doesNotMatch(sms, /STOP/);
});
test("template: fallback text still gets the disclosure on first contact", () => {
  const sms = buildMissedCallSms({ brokerageName: null, isFirstContact: true });
  assert.match(sms, /^Sorry we missed your call!/);
  assert.match(sms, /Reply STOP to opt out/i);
});

// ── Consent record: basis "inbound_call" + Call SID event ref (KAN-61) ───────
test("consent: inbound_call basis, CallSid event ref, caller/tenant/timestamp", () => {
  const r = buildConsentRecord({
    teamId: "t1", leadId: "LEAD#+15551234567", phone: "+15551234567",
    source: MISSED_CALL_SOURCE, basis: CONSENT_BASIS_INBOUND_CALL,
    eventRef: "CA9deadbeef", nowMs: 1_000_000,
  });
  assert.equal(r.consent_basis, "inbound_call");
  assert.equal(r.inbound_event_ref, "CA9deadbeef");   // the Twilio Call SID
  assert.equal(r.PK, "TEAM#t1");
  assert.equal(r.SK, "+15551234567#1000000");
  assert.equal(r.phone, "+15551234567");
  assert.equal(r.team_id, "t1");
  assert.equal(r.lead_id, "LEAD#+15551234567");
  assert.equal(r.source, "missed_call");
  assert.equal(r.source_key, "TEAM#t1#SRC#missed_call");
  assert.equal(r.channel, "sms");
  assert.equal(r.agent_attested, true);
  assert.equal(r.recorded_at, new Date(1_000_000).toISOString());
  assert.equal(r.recorded_ms, 1_000_000);
});

// ── Suppression + quiet-hours decision (KAN-59/60) ───────────────────────────
const EAST = "+12125550123";                        // area 212 → Eastern (-5)
const OPEN_MS  = Date.UTC(2026, 0, 15, 15, 0, 0);   // 10:00 ET — open window
const QUIET_MS = Date.UTC(2026, 0, 15, 7, 0, 0);    //  2:00 ET — quiet hours

test("decision: opted-out caller → suppress, even during open hours", () => {
  assert.deepEqual(textBackDecision({ phone: EAST, optedOut: true, nowMs: OPEN_MS }), { action: "suppress" });
  assert.deepEqual(textBackDecision({ phone: EAST, optedOut: true, nowMs: QUIET_MS }), { action: "suppress" });
});
test("decision: quiet-hours call → defer to the outbox at ~08:05 local", () => {
  const d = textBackDecision({ phone: EAST, optedOut: false, nowMs: QUIET_MS });
  assert.equal(d.action, "defer");
  assert.equal(d.dueISO, "2026-01-15T13:05:00.000Z"); // 08:05 ET
  assert.equal(d.dueISO, nextFlushAtISO(EAST, QUIET_MS));
});
test("decision: open-window call → send now", () => {
  assert.deepEqual(textBackDecision({ phone: EAST, optedOut: false, nowMs: OPEN_MS }), { action: "send" });
});
test("decision (T2): a lead a human took over in FUB → suppress with reason paused, in open and quiet hours; opt-out shape unchanged", () => {
  assert.deepEqual(textBackDecision({ phone: EAST, paused: true, nowMs: OPEN_MS }), { action: "suppress", reason: "paused" });
  assert.deepEqual(textBackDecision({ phone: EAST, paused: true, nowMs: QUIET_MS }), { action: "suppress", reason: "paused" });
  assert.deepEqual(textBackDecision({ phone: EAST, optedOut: true, paused: true, nowMs: OPEN_MS }), { action: "suppress" }, "opt-out still reported first");
  for (const v of [false, undefined, null, "true", 1]) assert.equal(textBackDecision({ phone: EAST, paused: v, nowMs: OPEN_MS }).action, "send", `paused=${String(v)} is not a pause (literal true only)`);
});
test("missed_call/index.mjs reads the PAUSE row with the opt-out row and logs the pause distinctly (source contract)", () => {
  const src = readFileSync(new URL("../lambda_src/missed_call/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("Key: { PK: `TEAM#${teamId}#PAUSE`,  SK: fromPhone }"));
  assert.ok(src.includes("paused: !!paused.Item"));
  assert.ok(src.includes("MISSED_CALL_SUPPRESSED_PAUSED"));
});

// ── SYS#OUTBOX deferral item: must match the ai / outbox_flush contract ──────
test("outbox item: PK/SK/fields byte-compatible with outbox_flush", () => {
  const it = outboxItem({ teamId: "t1", phone: EAST, body: "hello", twilioNumber: "+15550001111", nowMs: QUIET_MS });
  assert.equal(it.PK, "SYS#OUTBOX");
  assert.equal(it.SK, `2026-01-15T13:05:00.000Z#t1#${EAST}#${QUIET_MS}`);
  assert.equal(it.team_id, "t1");
  assert.equal(it.phone, EAST);
  assert.equal(it.body, "hello");
  assert.equal(it.twilio_number, "+15550001111");
  assert.equal(it.due_at, "2026-01-15T13:05:00.000Z");
  assert.equal(it.created_at, QUIET_MS);
  assert.equal(it.expires_at, Math.floor(QUIET_MS / 1000) + 604_800); // 7-day TTL
  // due item sorts before the flush sweep's `${nowISO}#￿` sentinel once due
  assert.equal(it.SK <= `2026-01-15T13:05:00.000Z#￿`, true);
  assert.equal(it.SK <= `2026-01-15T13:04:59.000Z#￿`, false); // not before it's due
});

// ── CallSid idempotency marker ───────────────────────────────────────────────
test("dedup marker: keyed by CallSid with a 24-h TTL", () => {
  const m = callEventDedupItem({ callSid: "CA9deadbeef", teamId: "t1", nowMs: 1_000_000 });
  assert.equal(m.PK, "MISSEDCALL#CA9deadbeef");
  assert.equal(m.SK, "EVENT");
  assert.equal(m.team_id, "t1");
  assert.equal(m.expires_at, Math.floor(1_000_000 / 1000) + 86_400);
});

// ── LEAD row + CONV turn: same shapes the standard pipeline reads ────────────
test("lead item: canonical ingest shape with deterministic lead_id (D-3)", () => {
  const it = missedCallLeadItem({ teamId: "t1", phone: "+15551234567", nowMs: OPEN_MS });
  assert.equal(it.PK, "TEAM#t1#LEAD");
  assert.equal(it.SK, "LEAD#+15551234567");
  assert.equal(it.lead_id, "LEAD#+15551234567");   // == SK, derived from phone
  assert.equal(it.team_id, "t1");
  assert.equal(it.source, MISSED_CALL_SOURCE);
  assert.equal(it.routing_status, "PENDING");
  assert.equal(it.gsi1pk, "TEAM#t1#LEAD");         // lead-status-index keys
  assert.equal(it.gsi1sk, new Date(OPEN_MS).toISOString());
  assert.equal(it.created_at, new Date(OPEN_MS).toISOString());
  assert.equal(it.expires_at, Math.floor(OPEN_MS / 1000) + 15_552_000); // 180-d hot window (KAN-69)
  assert.equal(it.name, null);
  assert.equal(it.email, null);
});
test("conversation turn: same TEAM#<id>#CONV shape the ai lambda persists", () => {
  const it = conversationTurnItem({ teamId: "t1", phone: "+15551234567", content: "hi there", nowMs: OPEN_MS });
  assert.equal(it.PK, "TEAM#t1#CONV");
  assert.equal(it.SK, `+15551234567#${OPEN_MS}`);
  assert.equal(it.role, "assistant"); // reply path must see a prior assistant turn
  assert.equal(it.content, "hi there");
  assert.equal(it.channel, "sms");
  assert.equal(it.expires_at, Math.floor(OPEN_MS / 1000) + 15_552_000);
});

// ── Provisioning: voiceUrl on newly purchased numbers (KAN-60) ───────────────
test("purchase params: voiceUrl+voiceMethod added when the voice webhook is set", () => {
  assert.deepEqual(
    numberPurchaseParams("+15550001111", "https://api.example/v1/webhook/twilio", "https://api.example/v1/webhook/twilio/voice"),
    {
      phoneNumber: "+15550001111",
      smsMethod: "POST",
      smsUrl: "https://api.example/v1/webhook/twilio",
      voiceMethod: "POST",
      voiceUrl: "https://api.example/v1/webhook/twilio/voice",
    },
  );
});
test("purchase params: unset voice webhook keeps today's SMS-only config byte-identically", () => {
  assert.deepEqual(
    numberPurchaseParams("+15550001111", "https://api.example/v1/webhook/twilio", null),
    { phoneNumber: "+15550001111", smsMethod: "POST", smsUrl: "https://api.example/v1/webhook/twilio" },
  );
});

// ── Drift guards: local copies must stay byte-identical (founders.mjs precedent)
test("missed_call/comms.mjs is a byte-identical copy of ai/comms.mjs", () => {
  const a = readFileSync(new URL("../lambda_src/ai/comms.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/missed_call/comms.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
test("missed_call/consent.mjs is a byte-identical copy of ingest/consent.mjs", () => {
  const a = readFileSync(new URL("../lambda_src/ingest/consent.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/missed_call/consent.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
