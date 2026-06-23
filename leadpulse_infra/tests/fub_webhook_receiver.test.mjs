import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeFubSignature, verifyFubSignature, parseWebhookEvent,
} from "../lambda_src/fub_webhook_receiver/signature.mjs";

const KEY = "x-system-key-abc";
const BODY = JSON.stringify({ eventId: "e1", event: "peopleCreated", resourceIds: [1234], uri: "https://api.followupboss.com/v1/people?id=1234" });

// ── computeFubSignature / verifyFubSignature ─────────────────────────────────
test("verifyFubSignature: accepts a correctly computed signature", () => {
  const sig = computeFubSignature(BODY, KEY);
  assert.equal(verifyFubSignature(BODY, sig, KEY), true);
});
test("verifyFubSignature: rejects a tampered body", () => {
  const sig = computeFubSignature(BODY, KEY);
  assert.equal(verifyFubSignature(BODY + " ", sig, KEY), false);
});
test("verifyFubSignature: rejects the wrong key", () => {
  const sig = computeFubSignature(BODY, KEY);
  assert.equal(verifyFubSignature(BODY, sig, "other-key"), false);
});
test("verifyFubSignature: rejects missing inputs", () => {
  assert.equal(verifyFubSignature(BODY, "", KEY), false);
  assert.equal(verifyFubSignature(BODY, computeFubSignature(BODY, KEY), ""), false);
  assert.equal(verifyFubSignature(null, "sig", KEY), false);
});
test("verifyFubSignature: length mismatch is not a throw", () => {
  assert.equal(verifyFubSignature(BODY, "short", KEY), false);
});

// ── parseWebhookEvent ────────────────────────────────────────────────────────
test("parseWebhookEvent: shapes a valid notification", () => {
  const e = parseWebhookEvent(BODY);
  assert.equal(e.event, "peopleCreated");
  assert.equal(e.eventId, "e1");
  assert.deepEqual(e.resourceIds, ["1234"]); // stringified
  assert.equal(e.uri, "https://api.followupboss.com/v1/people?id=1234");
});
test("parseWebhookEvent: malformed JSON → null", () => {
  assert.equal(parseWebhookEvent("{not json"), null);
  assert.equal(parseWebhookEvent("123"), null); // non-object
});
test("parseWebhookEvent: missing resourceIds → empty array", () => {
  const e = parseWebhookEvent(JSON.stringify({ event: "peopleCreated" }));
  assert.deepEqual(e.resourceIds, []);
  assert.equal(e.uri, null);
});
