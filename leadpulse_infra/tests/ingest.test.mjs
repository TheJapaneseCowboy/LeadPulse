import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import {
  verifyWebhookSignature, isFresh, hasConsent,
  nonceKey, dedupKey, replyAction, replyGate, suppressionItem,
  FRESHNESS_WINDOW_MS,
} from "../lambda_src/ingest/security.mjs";

// KAN-66: the ingest security boundary (Security Spec §5) — HMAC validation,
// replay guards, TCPA consent gate, and the STOP/START reply decision.

const SECRET = "team-hmac-secret";
const BODY = JSON.stringify({ phone: "+15551234567", opted_in: true, timestamp: 1, nonce: "n1" });
const sign = (body, secret) =>
  crypto.createHmac("sha256", secret).update(body).digest("hex");

// ── HMAC signature (Law 4: validate before reading any payload) ──────────────
test("HMAC: accepts a correctly signed body", () => {
  assert.equal(verifyWebhookSignature(BODY, sign(BODY, SECRET), SECRET), true);
});
test("HMAC: rejects a signature from the wrong secret", () => {
  assert.equal(verifyWebhookSignature(BODY, sign(BODY, "other-team-secret"), SECRET), false);
});
test("HMAC: rejects a tampered body", () => {
  const sig = sign(BODY, SECRET);
  assert.equal(verifyWebhookSignature(BODY + " ", sig, SECRET), false);
});
test("HMAC: rejects a missing / empty signature", () => {
  assert.equal(verifyWebhookSignature(BODY, "", SECRET), false);
  assert.equal(verifyWebhookSignature(BODY, undefined, SECRET), false);
  assert.equal(verifyWebhookSignature(BODY, null, SECRET), false);
});
test("HMAC: rejects non-hex garbage of the correct length (no throw → 401, not 500)", () => {
  const garbage = "z".repeat(64); // right string length, invalid hex
  assert.equal(verifyWebhookSignature(BODY, garbage, SECRET), false);
});
test("HMAC: rejects a truncated signature", () => {
  assert.equal(verifyWebhookSignature(BODY, sign(BODY, SECRET).slice(0, 32), SECRET), false);
});
test("HMAC: fails closed when the secret is missing", () => {
  assert.equal(verifyWebhookSignature(BODY, sign(BODY, SECRET), ""), false);
});
test("HMAC: empty body signs as empty string (matches handler's `event.body ?? \"\"`)", () => {
  assert.equal(verifyWebhookSignature(null, sign("", SECRET), SECRET), true);
});

// ── Replay: timestamp freshness ───────────────────────────────────────────────
test("freshness: accepts a timestamp inside the 5-min window", () => {
  assert.equal(isFresh(1_000_000, 1_000_000 + FRESHNESS_WINDOW_MS), true);
});
test("freshness: rejects a stale timestamp (just past the window)", () => {
  assert.equal(isFresh(1_000_000, 1_000_000 + FRESHNESS_WINDOW_MS + 1), false);
});
test("freshness: rejects a missing / non-numeric timestamp", () => {
  assert.equal(isFresh(undefined, 1_000_000), false);
  assert.equal(isFresh(null, 1_000_000), false);
  assert.equal(isFresh("1000000", 1_000_000), false);
});

// ── Replay: nonce + lead dedup key derivation ────────────────────────────────
test("nonceKey is team-scoped (one team's nonce cannot collide with another's)", () => {
  assert.equal(nonceKey("t1", "abc"), "NONCE#t1#abc");
  assert.notEqual(nonceKey("t1", "abc"), nonceKey("t2", "abc"));
});
test("dedupKey: deterministic — the same lead always derives the same key", () => {
  assert.equal(dedupKey("t1", "+1555", "a@b.c"), dedupKey("t1", "+1555", "a@b.c"));
});
test("dedupKey: team-scoped and sensitive to phone and email", () => {
  const base = dedupKey("t1", "+1555", "a@b.c");
  assert.notEqual(dedupKey("t2", "+1555", "a@b.c"), base); // other team
  assert.notEqual(dedupKey("t1", "+1556", "a@b.c"), base); // other phone
  assert.notEqual(dedupKey("t1", "+1555", "x@b.c"), base); // other email
  assert.ok(base.startsWith("DEDUP#t1#"));
});
test("dedupKey: missing email hashes as empty string (matches prior inline behavior)", () => {
  assert.equal(dedupKey("t1", "+1555", undefined), dedupKey("t1", "+1555", null));
});

// ── TCPA consent gate ─────────────────────────────────────────────────────────
test("consent: only literal boolean true passes the gate", () => {
  assert.equal(hasConsent({ opted_in: true }), true);
  assert.equal(hasConsent({ opted_in: "true" }), false); // string is NOT consent
  assert.equal(hasConsent({ opted_in: 1 }), false);
  assert.equal(hasConsent({}), false);
  assert.equal(hasConsent(undefined), false);
});

// ── STOP / START reply decision (KAN-15) ─────────────────────────────────────
test("STOP → suppress, regardless of prior opt-out state", () => {
  assert.equal(replyAction("STOP", false), "suppress");
  assert.equal(replyAction("stop", true), "suppress");
  assert.equal(replyAction("  Unsubscribe.  ", false), "suppress");
});
test("START while opted out → resubscribe", () => {
  assert.equal(replyAction("START", true), "resubscribe");
  assert.equal(replyAction("unstop", true), "resubscribe");
  assert.equal(replyAction("yes", true), "resubscribe");
});
test("non-START message while opted out → drop (never engage)", () => {
  assert.equal(replyAction("hello, is the house still available?", true), "drop");
});
test("normal reply while subscribed → enqueue for the AI", () => {
  assert.equal(replyAction("what's the asking price?", false), "enqueue");
});
test("START-family words from a subscribed lead are normal replies, not opt-ins", () => {
  assert.equal(replyAction("yes, tomorrow works", false), "enqueue");
  assert.equal(replyAction("start the paperwork please", false), "enqueue");
});

// ── Suppression marker shape ──────────────────────────────────────────────────
test("suppressionItem writes the marker the AI + outbox flush both honor", () => {
  const item = suppressionItem("t1", "+15551234567", "2026-07-02T00:00:00.000Z");
  assert.deepEqual(item, {
    PK: "TEAM#t1#OPTOUT",
    SK: "+15551234567",
    opted_out_at: "2026-07-02T00:00:00.000Z",
    channel: "sms",
  });
});

// ── Reply gate (launch hardening): live tenant + known lead only ─────────────
test("replyGate: active tenant with an existing LEAD row → allow", () => {
  assert.deepEqual(replyGate({ team: { subscription_status: "active" }, leadItem: { PK: "TEAM#t1#LEAD" } }), { allow: true });
});
test("replyGate: canceled / past_due / missing status → subscription_inactive", () => {
  for (const status of ["canceled", "past_due", "trialing", undefined]) {
    assert.deepEqual(replyGate({ team: { subscription_status: status }, leadItem: { PK: "x" } }), { allow: false, reason: "subscription_inactive" }, String(status));
  }
});
test("replyGate: active tenant but no LEAD row (stranger / aged-out lead) → unknown_lead", () => {
  assert.deepEqual(replyGate({ team: { subscription_status: "active" }, leadItem: undefined }), { allow: false, reason: "unknown_lead" });
});
test("replyGate: subscription check wins over lead check (no spend for dead tenants)", () => {
  assert.equal(replyGate({ team: { subscription_status: "canceled" }, leadItem: undefined }).reason, "subscription_inactive");
});

// ── Contract: twilio-number-index lookups must filter to METADATA ───────────
// SYS#OUTBOX rows carry `twilio_number` too and land in the same GSI; an
// unfiltered Limit-1 query could resolve an inbound SMS/call to "SYS#OUTBOX".
test("twilio-number-index queries in ingest and missed_call filter SK = METADATA and never Limit: 1", () => {
  for (const rel of ["../lambda_src/ingest/index.mjs", "../lambda_src/missed_call/index.mjs"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    const i = src.indexOf('IndexName:                 "twilio-number-index"');
    assert.ok(i > 0, rel);
    const block = src.slice(i, src.indexOf("}));", i));
    assert.match(block, /FilterExpression:\s+"SK = :meta"/, rel);
    assert.match(block, /":meta": "METADATA"/, rel);
    assert.doesNotMatch(block, /Limit:\s*1/, rel);
  }
});

// Resubscribe evidence: the twilioHandler must write the consent-table row
// BEFORE it clears the OPTOUT marker, and without a swallowing .catch, so a
// failed evidence write leaves the lead suppressed (fail closed).
test("twilioHandler: START writes resubscribe evidence to CONSENT_TABLE before clearing suppression, fatally", () => {
  const src = readFileSync(new URL("../lambda_src/ingest/index.mjs", import.meta.url), "utf8");
  const start = src.indexOf('if (action === "resubscribe") {');
  assert.ok(start > 0, "resubscribe branch exists");
  const block = src.slice(start, src.indexOf("LEAD_OPTIN", start));
  const evidenceAt = block.indexOf("resubscribeEvidenceItem(");
  const deleteAt = block.indexOf("DeleteCommand(");
  assert.ok(evidenceAt > 0 && deleteAt > 0);
  assert.ok(evidenceAt < deleteAt, "evidence row is written before the OPTOUT marker is deleted");
  const put = block.slice(block.lastIndexOf("PutCommand(", evidenceAt), block.indexOf("}));", evidenceAt) + 4);
  assert.match(put, /TableName:\s*process\.env\.CONSENT_TABLE/);
  assert.match(put, /sid:\s*params\.MessageSid/);
  assert.doesNotMatch(block.slice(0, deleteAt), /\.catch\(/, "the evidence write is not swallowed");
});
