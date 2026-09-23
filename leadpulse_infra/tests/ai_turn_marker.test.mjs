import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TURN_MARKER_TTL_S, TURN_MARKER_STALE_MS, TURN_MARKER_CONDITION,
  turnMarkerKey, turnMarkerItem, isStaleStart, conflictAction, claimStaleParams, markSentParams,
} from "../lambda_src/ai/turn_marker.mjs";

// Per-SQS-message idempotency for the AI turn (launch hardening).
const NOW = 1_800_000_000_000;

test("marker: keyed by SQS messageId, conditional put, 24-h TTL, starts as 'started'", () => {
  const it = turnMarkerItem("msg-1", NOW);
  assert.deepEqual(turnMarkerKey("msg-1"), { PK: "AITURN#msg-1", SK: "TURN" });
  assert.equal(it.stage, "started");
  assert.equal(it.started_at, NOW);
  assert.equal(it.expires_at, Math.floor(NOW / 1000) + TURN_MARKER_TTL_S);
  assert.equal(TURN_MARKER_CONDITION, "attribute_not_exists(PK)");
  assert.throws(() => turnMarkerKey(""), /required/);
});

test("stale detection: a 'started' marker older than the lambda timeout belongs to a dead run", () => {
  assert.equal(TURN_MARKER_STALE_MS, 240_000); // must equal the ai lambda timeout in lambda.tf
  assert.equal(isStaleStart({ stage: "started", started_at: NOW - 240_001 }, NOW), true);
  assert.equal(isStaleStart({ stage: "started", started_at: NOW - 10_000 }, NOW), false);
  assert.equal(isStaleStart({ stage: "sent", started_at: NOW - 999_999 }, NOW), false);
});

test("conflictAction: sent → skip (never double-text); fresh started → back off; stale started / missing → claim", () => {
  assert.equal(conflictAction({ stage: "sent", started_at: NOW - 5 }, NOW), "skip_sent");
  assert.equal(conflictAction({ stage: "started", started_at: NOW - 5_000 }, NOW), "backoff");
  assert.equal(conflictAction({ stage: "started", started_at: NOW - 300_000 }, NOW), "claim_stale");
  assert.equal(conflictAction(undefined, NOW), "claim_stale");
});

test("claimStaleParams: compare-and-set on started_at so two containers cannot both claim", () => {
  const p = claimStaleParams({ tableName: "tbl", messageId: "msg-1", previousStartedAt: 123, nowMs: NOW });
  assert.deepEqual(p.Key, { PK: "AITURN#msg-1", SK: "TURN" });
  assert.match(p.ConditionExpression, /started_at = :prev/);
  assert.equal(p.ExpressionAttributeValues[":prev"], 123);
  assert.equal(p.ExpressionAttributeValues[":now"], NOW);
});

test("markSentParams: flips the stage only", () => {
  const p = markSentParams({ tableName: "tbl", messageId: "msg-1", nowMs: NOW });
  assert.equal(p.UpdateExpression, "SET stage = :sent, sent_at = :now");
  assert.equal(p.ExpressionAttributeValues[":sent"], "sent");
});
