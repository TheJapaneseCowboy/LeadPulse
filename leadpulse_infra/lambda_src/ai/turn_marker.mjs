/**
 * AI-turn idempotency marker (launch hardening) — pure, node builtins only,
 * unit-tested in tests/ai_turn_marker.test.mjs.
 *
 * SQS is at-least-once and the ai lambda's work is not naturally idempotent:
 * a redelivery (Lambda timeout mid-batch, a throw after the Twilio send) used
 * to re-call Anthropic, re-text the lead and re-persist the turn 25 minutes
 * later. One marker per SQS messageId closes that:
 *
 *   AITURN#<messageId> / TURN   { stage: "started" | "sent", started_at, expires_at (24 h) }
 *
 *   • conditional Put (attribute_not_exists) claims the turn;
 *   • stage → "sent" right after the lead-facing side effect (SMS or outbox);
 *   • on failure BEFORE the send the marker is deleted so the redelivery re-runs
 *     the turn in full;
 *   • on failure AFTER the send the marker stays "sent": the redelivery is acked
 *     as AI_TURN_ALREADY_SENT (never double-text) and the partial failure is
 *     logged for follow-up;
 *   • a "started" marker older than the Lambda's max runtime belongs to a run
 *     that was killed (timeout) — it may be claimed with a compare-and-set on
 *     started_at; a fresh one means another container is mid-turn → back off
 *     (fail the item; SQS redelivers after the visibility timeout).
 */
export const TURN_MARKER_TTL_S      = 24 * 3600;
export const TURN_MARKER_STALE_MS   = 240_000;   // = ai lambda timeout (lambda.tf); a run cannot outlive this
export const TURN_MARKER_CONDITION  = "attribute_not_exists(PK)";

export function turnMarkerKey(messageId) {
  if (!messageId) throw new Error("messageId required");
  return { PK: `AITURN#${messageId}`, SK: "TURN" };
}

export function turnMarkerItem(messageId, nowMs = Date.now()) {
  return { ...turnMarkerKey(messageId), stage: "started", started_at: nowMs, expires_at: Math.floor(nowMs / 1000) + TURN_MARKER_TTL_S };
}

/** true when a "started" marker is old enough that its run is certainly dead. */
export function isStaleStart(marker, nowMs = Date.now(), staleMs = TURN_MARKER_STALE_MS) {
  return marker?.stage === "started" && nowMs - Number(marker.started_at ?? 0) > staleMs;
}

/** Decide what to do when the conditional Put lost: "skip_sent" | "claim_stale" | "backoff". */
export function conflictAction(marker, nowMs = Date.now()) {
  if (!marker) return "claim_stale";              // marker vanished between Put and Get (released) → try to claim
  if (marker.stage === "sent") return "skip_sent";
  return isStaleStart(marker, nowMs) ? "claim_stale" : "backoff";
}

/** Compare-and-set claim of a stale "started" marker. */
export function claimStaleParams({ tableName, messageId, previousStartedAt, nowMs = Date.now() }) {
  return {
    TableName:                 tableName,
    Key:                       turnMarkerKey(messageId),
    UpdateExpression:          "SET stage = :s, started_at = :now, expires_at = :exp",
    ConditionExpression:       "attribute_not_exists(PK) OR (stage = :s AND started_at = :prev)",
    ExpressionAttributeValues: { ":s": "started", ":now": nowMs, ":prev": previousStartedAt ?? 0, ":exp": Math.floor(nowMs / 1000) + TURN_MARKER_TTL_S },
  };
}

export function markSentParams({ tableName, messageId, nowMs = Date.now() }) {
  return {
    TableName:                 tableName,
    Key:                       turnMarkerKey(messageId),
    UpdateExpression:          "SET stage = :sent, sent_at = :now",
    ExpressionAttributeValues: { ":sent": "sent", ":now": nowMs },
  };
}
