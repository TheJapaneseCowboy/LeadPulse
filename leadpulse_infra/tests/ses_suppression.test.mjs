import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeEmail, suppressionKey, suppressionItem,
  extractSuppressions, parseSnsRecords,
} from "../lambda_src/ses_events/suppression.mjs";

// KAN-74: SES bounce/complaint suppression — the "hard-bounced addresses are
// never mailed again" guarantee behind our production-access request.

// ── Record shapes ────────────────────────────────────────────────────────────
test("suppressionKey/item: email-scoped permanent record, no TTL", () => {
  assert.deepEqual(suppressionKey("a@b.co"), { PK: "SYS#SUPPRESS#a@b.co", SK: "SUPPRESS" });
  const it = suppressionItem("a@b.co", "bounce", "2026-08-07T00:00:00.000Z");
  assert.deepEqual(it, {
    PK: "SYS#SUPPRESS#a@b.co", SK: "SUPPRESS",
    email: "a@b.co", reason: "bounce", suppressed_at: "2026-08-07T00:00:00.000Z",
  });
  assert.equal("expires_at" in it, false); // permanent by design
});

// ── extractSuppressions: the only three verdicts that exist ──────────────────
const hardBounce = (emails, typeKey = "eventType") => ({
  [typeKey]: "Bounce",
  bounce: { bounceType: "Permanent", bouncedRecipients: emails.map((e) => ({ emailAddress: e })) },
});

test("Permanent bounce → suppress each recipient (event AND notification formats)", () => {
  // Config-set SNS destinations publish eventType; identity-level notifications
  // publish notificationType. Both must work — this is load-bearing.
  for (const key of ["eventType", "notificationType"]) {
    assert.deepEqual(
      extractSuppressions(hardBounce(["Dead@Example.com"], key)),
      [{ email: "dead@example.com", reason: "bounce" }],
    );
  }
});

test("Transient (soft) bounce → nothing (SES retries those itself)", () => {
  const soft = { eventType: "Bounce", bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: "full@inbox.co" }] } };
  assert.deepEqual(extractSuppressions(soft), []);
});

test("Complaint → suppress the complainer", () => {
  const msg = { eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: "angry@example.com" }] } };
  assert.deepEqual(extractSuppressions(msg), [{ email: "angry@example.com", reason: "complaint" }]);
});

test("duplicates deduped, invalid addresses dropped, junk input → []", () => {
  const msg = hardBounce(["a@b.co", "A@B.CO", "not-an-email"]);
  assert.deepEqual(extractSuppressions(msg), [{ email: "a@b.co", reason: "bounce" }]);
  for (const junk of [null, undefined, {}, { eventType: "Delivery" }, { eventType: "Bounce" }, "string"])
    assert.deepEqual(extractSuppressions(junk), []);
});

// ── parseSnsRecords: at-least-once SNS delivery, hostile payloads ────────────
test("parses valid SNS records, skips malformed, never throws", () => {
  const event = { Records: [
    { Sns: { Message: JSON.stringify(hardBounce(["x@y.co"])) } },
    { Sns: { Message: "{not json" } },
    { Sns: {} },
    {},
    { Sns: { Message: JSON.stringify("just-a-string") } },
  ] };
  const msgs = parseSnsRecords(event);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].eventType, "Bounce");
  assert.deepEqual(parseSnsRecords(null), []);
  assert.deepEqual(parseSnsRecords({}), []);
});

test("normalizeEmail lowercases, trims, validates", () => {
  assert.equal(normalizeEmail("  Agent@Example.COM "), "agent@example.com");
  assert.equal(normalizeEmail("nope"), null);
  assert.equal(normalizeEmail(undefined), null);
});

// ── Drift guard: ai/ carries a byte-identical copy ───────────────────────────
test("ses_events/suppression.mjs and ai/suppression.mjs are identical", () => {
  const a = readFileSync(new URL("../lambda_src/ses_events/suppression.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/ai/suppression.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
