/**
 * Twilio delivery-status webhook — pure parsing + decision helpers for
 * POST /v1/webhook/twilio/status (ingest/index.mjs twilioStatusHandler).
 * Dependency-free so tests/delivery_status.test.mjs covers every branch.
 *
 * Twilio posts one form-encoded callback per status transition of a message
 * sent with `statusCallback` (queued → sending → sent → delivered, or
 * failed / undelivered with an ErrorCode such as 30034 "carrier filtered").
 * Callbacks may arrive out of order or more than once, so the row update is
 * CONDITIONAL: the status never moves backwards and a terminal state is never
 * overwritten.
 */

export const STATUS_ROUTE_KEY = "POST /v1/webhook/twilio/status";
export const STATUS_PATH      = "/v1/webhook/twilio/status";

// Rank per Twilio MessageStatus. Terminal states share the top rank so no
// terminal state can replace another (delivered ↔ failed is never legitimate).
const STATUS_RANK = Object.freeze({
  accepted:    0,
  scheduled:   0,
  queued:      1,
  sending:     2,
  sent:        3,
  delivered:   4,
  undelivered: 4,
  failed:      4,
  canceled:    4,
});
const TERMINAL = new Set(["delivered", "undelivered", "failed", "canceled"]);
const FAILURE  = new Set(["failed", "undelivered"]);

export const DELIVERY_LOOKUP_SK    = "DELIVERY";
export const DELIVERY_LOOKUP_TTL_S = 7 * 86_400;   // mirrors the sender-side delivery.mjs

/** True when the API Gateway event is the status webhook (routeKey exact; rawPath for direct invokes). */
export function isStatusRoute(event) {
  return event?.routeKey === STATUS_ROUTE_KEY || !!event?.rawPath?.endsWith(STATUS_PATH);
}

/**
 * Twilio's signed request as API Gateway (HTTP API, payload v2) delivers it:
 * form bodies arrive base64-encoded (isBase64Encoded=true), and the signature
 * covers the full public URL. Shared by the inbound SMS and status handlers.
 */
export function twilioRequestFromEvent(event = {}) {
  const headers = event.headers ?? {};
  const sig     = headers["x-twilio-signature"] ?? headers["X-Twilio-Signature"] ?? "";
  const url     = `https://${event.requestContext?.domainName ?? ""}${event.rawPath ?? ""}`;
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf8")
    : (event.body ?? "");
  const params  = Object.fromEntries(new URLSearchParams(rawBody).entries());
  return { sig, url, params };
}

/**
 * Signature gate: `validate(authToken, sig, url, params)` is twilio.validateRequest
 * in production and injectable in tests. Fail-closed on any missing input.
 */
export function verifyTwilioEvent(event, authToken, validate) {
  const req = twilioRequestFromEvent(event);
  if (!authToken || !req.sig || typeof validate !== "function") return { ok: false, params: req.params };
  let ok = false;
  try { ok = validate(authToken, req.sig, req.url, req.params) === true; } catch { ok = false; }
  return { ok, params: req.params };
}

/** `{ sid, status, errorCode, to, from }` or null when MessageSid/MessageStatus is missing. */
export function parseStatusCallback(params) {
  if (!params || typeof params !== "object") return null;
  const sid    = typeof params.MessageSid === "string" ? params.MessageSid.trim() : "";
  const status = typeof params.MessageStatus === "string" ? params.MessageStatus.trim().toLowerCase() : "";
  if (!sid || !status) return null;
  const code = params.ErrorCode == null ? "" : String(params.ErrorCode).trim();
  return {
    sid,
    status,
    errorCode: code ? code : null,
    to:   typeof params.To   === "string" && params.To   ? params.To   : null,
    from: typeof params.From === "string" && params.From ? params.From : null,
  };
}

/** Ordering rank of a status; null for an unknown status (never written). */
export function statusRank(status) {
  const r = STATUS_RANK[String(status ?? "").toLowerCase()];
  return r === undefined ? null : r;
}

export function isTerminalStatus(status) {
  return TERMINAL.has(String(status ?? "").toLowerCase());
}

/** failed / undelivered — the carrier did not deliver the text (alertable). */
export function isDeliveryFailure(status) {
  return FAILURE.has(String(status ?? "").toLowerCase());
}

/** Key of the SID#<sid> lookup item the senders write (delivery.mjs deliveryLookupKey). */
export function deliveryLookupKey(sid) {
  return { PK: `SID#${sid}`, SK: DELIVERY_LOOKUP_SK };
}

/**
 * Conditional UpdateItem recording the status on `key` (the CONV row, or the
 * SID lookup item when no row is known). The condition rejects duplicates,
 * out-of-order callbacks and any write over a terminal state — those surface
 * as ConditionalCheckFailedException and are no-ops for the caller.
 * `expiresAt` (epoch s) is applied only when the item has no TTL yet, so a
 * CONV row keeps its 180-day window while a fresh lookup item gets 7 days.
 * Returns null for an unknown status.
 */
export function deliveryUpdateParams({ tableName, key, status, errorCode = null, nowIso, teamId = null, expiresAt = null } = {}) {
  const rank = statusRank(status);
  if (!tableName || !key?.PK || !key?.SK || rank === null) return null;
  const sets = [
    "delivery_status = :s",
    "delivery_rank = :r",
    "delivery_terminal = :term",
    "delivery_error_code = :e",
    "delivery_updated_at = :t",
  ];
  const values = {
    ":s":    String(status).toLowerCase(),
    ":r":    rank,
    ":term": isTerminalStatus(status),
    ":e":    errorCode ?? null,
    ":t":    nowIso ?? new Date().toISOString(),
    ":f":    false,
  };
  if (teamId)    { sets.push("team_id = if_not_exists(team_id, :team)"); values[":team"] = teamId; }
  if (expiresAt) { sets.push("expires_at = if_not_exists(expires_at, :x)"); values[":x"] = expiresAt; }
  return {
    TableName:                 tableName,
    Key:                       { PK: key.PK, SK: key.SK },
    UpdateExpression:          `SET ${sets.join(", ")}`,
    ConditionExpression:       "attribute_not_exists(delivery_rank) OR (delivery_rank < :r AND delivery_terminal = :f)",
    ExpressionAttributeValues: values,
  };
}
