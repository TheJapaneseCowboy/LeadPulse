import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  STATUS_ROUTE_KEY, isStatusRoute, twilioRequestFromEvent, verifyTwilioEvent,
  parseStatusCallback, statusRank, isTerminalStatus, isDeliveryFailure,
  deliveryLookupKey, deliveryUpdateParams, DELIVERY_LOOKUP_TTL_S,
} from "../lambda_src/ingest/delivery_status.mjs";
import {
  PROD_API_BASE_URL, STATUS_CALLBACK_PATH, statusCallbackUrl, withStatusCallback,
  deliveryLookupItem, deliveryLookupKey as senderLookupKey, DELIVERY_LOOKUP_TTL_S as SENDER_TTL_S,
} from "../lambda_src/ai/delivery.mjs";
import { isValidTwilioSignature, computeTwilioSignature } from "../lambda_src/missed_call/signature.mjs";
import { conversationTurnItem } from "../lambda_src/missed_call/records.mjs";

// Twilio delivery-status callbacks: every real send carries a statusCallback,
// the ingest webhook records the carrier outcome per message (conditionally,
// never backwards), and failed/undelivered is logged + alarmed.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const VALID = { MessageSid: "SM1234567890abcdef", MessageStatus: "delivered", To: "+15551234567", From: "+15557654321", AccountSid: "ACxxx" };

// ── statusCallback URL helper (sender side) ──────────────────────────────────
test("statusCallbackUrl: env base URL is used as-is + path", () => {
  assert.equal(statusCallbackUrl("https://api.dev.appointmentturn.com"), "https://api.dev.appointmentturn.com/v1/webhook/twilio/status");
});
test("statusCallbackUrl: missing / empty / non-string env → prod default", () => {
  assert.equal(PROD_API_BASE_URL, "https://api.appointmentturn.com");
  for (const v of [undefined, null, "", "   ", 42]) {
    assert.equal(statusCallbackUrl(v), `https://api.appointmentturn.com${STATUS_CALLBACK_PATH}`, `value ${String(v)}`);
  }
});
test("statusCallbackUrl: trailing slashes and padding are trimmed (no // in the path)", () => {
  assert.equal(statusCallbackUrl("https://api.staging.appointmentturn.com/"), "https://api.staging.appointmentturn.com/v1/webhook/twilio/status");
  assert.equal(statusCallbackUrl("https://api.staging.appointmentturn.com///"), "https://api.staging.appointmentturn.com/v1/webhook/twilio/status");
  assert.equal(statusCallbackUrl("  https://x.example  "), "https://x.example/v1/webhook/twilio/status");
});
test("withStatusCallback: attaches the callback, keeps to/from/body, never lets the caller override it", () => {
  const m = { to: "+15551234567", from: "+15557654321", body: "hi" };
  const out = withStatusCallback(m, "https://api.dev.appointmentturn.com");
  assert.deepEqual(out, { ...m, statusCallback: "https://api.dev.appointmentturn.com/v1/webhook/twilio/status" });
  assert.deepEqual(m, { to: "+15551234567", from: "+15557654321", body: "hi" }); // input untouched
  assert.equal(withStatusCallback({ ...m, statusCallback: "https://evil.example/x" }, undefined).statusCallback, `${PROD_API_BASE_URL}${STATUS_CALLBACK_PATH}`);
  assert.deepEqual(withStatusCallback(undefined, undefined), { statusCallback: `${PROD_API_BASE_URL}${STATUS_CALLBACK_PATH}` });
});

// ── Route detection ──────────────────────────────────────────────────────────
test("isStatusRoute: exact routeKey, rawPath fallback, and NOT the inbound SMS route", () => {
  assert.equal(STATUS_ROUTE_KEY, "POST /v1/webhook/twilio/status");
  assert.equal(isStatusRoute({ routeKey: "POST /v1/webhook/twilio/status" }), true);
  assert.equal(isStatusRoute({ rawPath: "/v1/webhook/twilio/status" }), true);
  assert.equal(isStatusRoute({ routeKey: "POST /v1/webhook/twilio", rawPath: "/v1/webhook/twilio" }), false);
  assert.equal(isStatusRoute({ routeKey: "POST /v1/webhook/twilio/voice" }), false);
  assert.equal(isStatusRoute({}), false);
  assert.equal(isStatusRoute(undefined), false);
});

// ── Twilio request extraction + signature gate (shared by both webhooks) ─────
const TOKEN = "twilio-auth-token-abc";
const DOMAIN = "api.dev.appointmentturn.com";
const formBody = (p) => new URLSearchParams(p).toString();
function signedEvent(params, { token = TOKEN, base64 = true, path = "/v1/webhook/twilio/status", tamperSig = null } = {}) {
  const url  = `https://${DOMAIN}${path}`;
  const body = formBody(params);
  const sig  = tamperSig ?? computeTwilioSignature(token, url, params);
  return {
    routeKey: `POST ${path}`, rawPath: path,
    requestContext: { domainName: DOMAIN },
    headers: { "x-twilio-signature": sig },
    isBase64Encoded: base64,
    body: base64 ? Buffer.from(body, "utf8").toString("base64") : body,
  };
}

test("twilioRequestFromEvent: decodes a base64 form body and builds the public URL", () => {
  const ev = signedEvent(VALID);
  const r  = twilioRequestFromEvent(ev);
  assert.equal(r.url, `https://${DOMAIN}/v1/webhook/twilio/status`);
  assert.deepEqual(r.params, VALID);
  assert.equal(r.sig, ev.headers["x-twilio-signature"]);
});
test("twilioRequestFromEvent: plain (non-base64) bodies and the capitalised header also work", () => {
  const ev = signedEvent(VALID, { base64: false });
  ev.headers = { "X-Twilio-Signature": ev.headers["x-twilio-signature"] };
  const r = twilioRequestFromEvent(ev);
  assert.deepEqual(r.params, VALID);
  assert.equal(r.sig, ev.headers["X-Twilio-Signature"]);
});
test("twilioRequestFromEvent: empty / missing body and headers never throw", () => {
  assert.deepEqual(twilioRequestFromEvent({}).params, {});
  assert.equal(twilioRequestFromEvent({}).sig, "");
  assert.deepEqual(twilioRequestFromEvent({ isBase64Encoded: true }).params, {});
  assert.deepEqual(twilioRequestFromEvent(undefined).params, {});
});
test("verifyTwilioEvent: accepts a correctly signed callback (validator = byte-equivalent of twilio.validateRequest)", () => {
  const r = verifyTwilioEvent(signedEvent(VALID), TOKEN, isValidTwilioSignature);
  assert.equal(r.ok, true);
  assert.deepEqual(r.params, VALID);
});
test("verifyTwilioEvent: rejects a bad signature, wrong token, tampered body, wrong path", () => {
  assert.equal(verifyTwilioEvent(signedEvent(VALID, { tamperSig: "AAAA" }), TOKEN, isValidTwilioSignature).ok, false);
  assert.equal(verifyTwilioEvent(signedEvent(VALID), "other-token", isValidTwilioSignature).ok, false);
  const tampered = signedEvent(VALID);
  tampered.body = Buffer.from(formBody({ ...VALID, MessageStatus: "failed" })).toString("base64");
  assert.equal(verifyTwilioEvent(tampered, TOKEN, isValidTwilioSignature).ok, false);
  const moved = signedEvent(VALID);
  moved.rawPath = "/v1/webhook/twilio";
  assert.equal(verifyTwilioEvent(moved, TOKEN, isValidTwilioSignature).ok, false);
});
test("verifyTwilioEvent: fails closed on missing signature / token / validator, or a throwing validator", () => {
  const ev = signedEvent(VALID);
  const noSig = { ...ev, headers: {} };
  assert.equal(verifyTwilioEvent(noSig, TOKEN, isValidTwilioSignature).ok, false);
  assert.equal(verifyTwilioEvent(ev, "", isValidTwilioSignature).ok, false);
  assert.equal(verifyTwilioEvent(ev, undefined, isValidTwilioSignature).ok, false);
  assert.equal(verifyTwilioEvent(ev, TOKEN, null).ok, false);
  assert.equal(verifyTwilioEvent(ev, TOKEN, () => { throw new Error("boom"); }).ok, false);
  assert.equal(verifyTwilioEvent(ev, TOKEN, () => "true").ok, false); // strict boolean only
});

// ── parseStatusCallback ──────────────────────────────────────────────────────
test("parse: valid payload → { sid, status, errorCode, to, from }", () => {
  assert.deepEqual(parseStatusCallback({ ...VALID, MessageStatus: "Delivered" }), {
    sid: "SM1234567890abcdef", status: "delivered", errorCode: null, to: "+15551234567", from: "+15557654321",
  });
});
test("parse: ErrorCode is kept as a string (30034 carrier filtered), blank → null", () => {
  assert.equal(parseStatusCallback({ ...VALID, MessageStatus: "undelivered", ErrorCode: "30034" }).errorCode, "30034");
  assert.equal(parseStatusCallback({ ...VALID, MessageStatus: "failed", ErrorCode: 30007 }).errorCode, "30007");
  assert.equal(parseStatusCallback({ ...VALID, ErrorCode: "" }).errorCode, null);
  assert.equal(parseStatusCallback({ ...VALID, ErrorCode: "  " }).errorCode, null);
});
test("parse: missing MessageSid / MessageStatus / both / blank → null", () => {
  const { MessageSid, MessageStatus, ...rest } = VALID;
  assert.equal(parseStatusCallback({ ...rest, MessageStatus }), null);
  assert.equal(parseStatusCallback({ ...rest, MessageSid }), null);
  assert.equal(parseStatusCallback(rest), null);
  assert.equal(parseStatusCallback({ ...VALID, MessageSid: "   " }), null);
  assert.equal(parseStatusCallback({ ...VALID, MessageStatus: "" }), null);
});
test("parse: non-object / null / missing To,From never throw", () => {
  assert.equal(parseStatusCallback(null), null);
  assert.equal(parseStatusCallback(undefined), null);
  assert.equal(parseStatusCallback("MessageSid=x"), null);
  const p = parseStatusCallback({ MessageSid: "SMx", MessageStatus: "sent" });
  assert.deepEqual(p, { sid: "SMx", status: "sent", errorCode: null, to: null, from: null });
});

// ── Ranks / terminal / failure ───────────────────────────────────────────────
test("statusRank: queued < sent < delivered; every Twilio status has a rank; unknown → null", () => {
  assert.ok(statusRank("queued") < statusRank("sent"));
  assert.ok(statusRank("sent") < statusRank("delivered"));
  assert.ok(statusRank("accepted") <= statusRank("queued"));
  assert.ok(statusRank("queued") < statusRank("sending"));
  assert.ok(statusRank("sending") < statusRank("sent"));
  assert.ok(statusRank("sent") < statusRank("failed"));
  assert.ok(statusRank("sent") < statusRank("undelivered"));
  for (const s of ["accepted", "scheduled", "queued", "sending", "sent", "delivered", "undelivered", "failed", "canceled"]) {
    assert.equal(typeof statusRank(s), "number", s);
  }
  assert.equal(statusRank("DELIVERED"), statusRank("delivered")); // case-insensitive
  assert.equal(statusRank("read"), null);
  assert.equal(statusRank(""), null);
  assert.equal(statusRank(undefined), null);
  assert.equal(statusRank(null), null);
});
test("terminal states share the top rank so no terminal state can replace another", () => {
  assert.equal(statusRank("delivered"), statusRank("failed"));
  assert.equal(statusRank("delivered"), statusRank("undelivered"));
  for (const s of ["delivered", "undelivered", "failed", "canceled"]) assert.equal(isTerminalStatus(s), true, s);
  for (const s of ["queued", "sending", "sent", "accepted", "", undefined]) assert.equal(isTerminalStatus(s), false, String(s));
});
test("isDeliveryFailure: failed + undelivered only (terminal); delivered/sent/canceled/unknown are not failures", () => {
  assert.equal(isDeliveryFailure("failed"), true);
  assert.equal(isDeliveryFailure("undelivered"), true);
  assert.equal(isDeliveryFailure("UNDELIVERED"), true);
  assert.equal(isTerminalStatus("failed") && isTerminalStatus("undelivered"), true);
  for (const s of ["delivered", "sent", "queued", "sending", "canceled", "nope", "", null, undefined]) {
    assert.equal(isDeliveryFailure(s), false, String(s));
  }
});

// ── deliveryUpdateParams (conditional UpdateItem) ────────────────────────────
const KEY = { PK: "TEAM#t1#CONV", SK: "+15551234567#1700000000000" };
test("update params: shape, SET clause, condition expression, values", () => {
  const p = deliveryUpdateParams({ tableName: "tbl", key: KEY, status: "failed", errorCode: "30034", nowIso: "2026-10-11T00:00:00.000Z" });
  assert.equal(p.TableName, "tbl");
  assert.deepEqual(p.Key, KEY);
  assert.equal(p.UpdateExpression, "SET delivery_status = :s, delivery_rank = :r, delivery_terminal = :term, delivery_error_code = :e, delivery_updated_at = :t");
  assert.equal(p.ConditionExpression, "attribute_not_exists(delivery_rank) OR (delivery_rank < :r AND delivery_terminal = :f)");
  assert.deepEqual(p.ExpressionAttributeValues, {
    ":s": "failed", ":r": statusRank("failed"), ":term": true, ":e": "30034", ":t": "2026-10-11T00:00:00.000Z", ":f": false,
  });
  // Every placeholder in the expressions is bound, and nothing extra is bound.
  const used = new Set([...(p.UpdateExpression + " " + p.ConditionExpression).matchAll(/:(\w+)/g)].map((m) => `:${m[1]}`));
  assert.deepEqual([...used].sort(), Object.keys(p.ExpressionAttributeValues).sort());
});
test("update params: non-terminal status → delivery_terminal=false, errorCode null, timestamp defaults to now", () => {
  const p = deliveryUpdateParams({ tableName: "tbl", key: KEY, status: "sent" });
  assert.equal(p.ExpressionAttributeValues[":term"], false);
  assert.equal(p.ExpressionAttributeValues[":e"], null);
  assert.equal(p.ExpressionAttributeValues[":s"], "sent");
  assert.ok(!Number.isNaN(Date.parse(p.ExpressionAttributeValues[":t"])));
});
test("update params: lookup-item upsert adds team_id + TTL only when absent (CONV row keeps its 180-day window)", () => {
  const p = deliveryUpdateParams({ tableName: "tbl", key: deliveryLookupKey("SMx"), status: "undelivered", errorCode: "30034", nowIso: "x", teamId: "t1", expiresAt: 1234 });
  assert.ok(p.UpdateExpression.includes("team_id = if_not_exists(team_id, :team)"));
  assert.ok(p.UpdateExpression.includes("expires_at = if_not_exists(expires_at, :x)"));
  assert.equal(p.ExpressionAttributeValues[":team"], "t1");
  assert.equal(p.ExpressionAttributeValues[":x"], 1234);
  const conv = deliveryUpdateParams({ tableName: "tbl", key: KEY, status: "delivered", nowIso: "x" });
  assert.equal(conv.UpdateExpression.includes("expires_at"), false);
  assert.equal(conv.UpdateExpression.includes("team_id"), false);
  assert.equal(":x" in conv.ExpressionAttributeValues, false);
});
test("update params: unknown status / missing table / missing key → null (nothing is written)", () => {
  assert.equal(deliveryUpdateParams({ tableName: "tbl", key: KEY, status: "read" }), null);
  assert.equal(deliveryUpdateParams({ tableName: "tbl", key: KEY, status: undefined }), null);
  assert.equal(deliveryUpdateParams({ tableName: "", key: KEY, status: "sent" }), null);
  assert.equal(deliveryUpdateParams({ tableName: "tbl", key: { PK: "x" }, status: "sent" }), null);
  assert.equal(deliveryUpdateParams({ tableName: "tbl", key: null, status: "sent" }), null);
  assert.equal(deliveryUpdateParams(), null);
});

// Evaluate the condition expression exactly as DynamoDB would, against a row
// in a given state, so the ordering contract is tested end-to-end in-process.
function conditionPasses(row, status) {
  const p = deliveryUpdateParams({ tableName: "tbl", key: KEY, status, nowIso: "x" });
  const v = p.ExpressionAttributeValues;
  if (row.delivery_rank === undefined) return true;                 // attribute_not_exists(delivery_rank)
  return row.delivery_rank < v[":r"] && row.delivery_terminal === v[":f"];
}
const rowAt = (status) => ({ delivery_rank: statusRank(status), delivery_terminal: isTerminalStatus(status) });
test("ordering: fresh row accepts any status; forward moves pass (queued→sent→delivered, sent→failed)", () => {
  assert.equal(conditionPasses({}, "queued"), true);
  assert.equal(conditionPasses({}, "failed"), true);
  assert.equal(conditionPasses(rowAt("queued"), "sent"), true);
  assert.equal(conditionPasses(rowAt("sent"), "delivered"), true);
  assert.equal(conditionPasses(rowAt("sent"), "failed"), true);
  assert.equal(conditionPasses(rowAt("sending"), "undelivered"), true);
});
test("ordering: out-of-order (delivered then sent) is rejected", () => {
  assert.equal(conditionPasses(rowAt("delivered"), "sent"), false);
  assert.equal(conditionPasses(rowAt("sent"), "queued"), false);
  assert.equal(conditionPasses(rowAt("failed"), "sent"), false);
});
test("ordering: duplicate of the same status is a no-op", () => {
  for (const s of ["queued", "sent", "delivered", "failed", "undelivered"]) {
    assert.equal(conditionPasses(rowAt(s), s), false, s);
  }
});
test("ordering: terminal states are never overwritten (failed↔delivered, undelivered→delivered)", () => {
  assert.equal(conditionPasses(rowAt("delivered"), "failed"), false);
  assert.equal(conditionPasses(rowAt("failed"), "delivered"), false);
  assert.equal(conditionPasses(rowAt("undelivered"), "delivered"), false);
  assert.equal(conditionPasses(rowAt("failed"), "undelivered"), false);
  assert.equal(conditionPasses(rowAt("canceled"), "sent"), false);
});

// ── SID lookup item (sender side) ↔ lookup key (ingest side) contract ────────
test("deliveryLookupItem: SID#<sid>/DELIVERY key, conv pointer, 7-day TTL", () => {
  const it = deliveryLookupItem({ sid: "SMabc", teamId: "t1", phone: "+15551234567", convPK: "TEAM#t1#CONV", convSK: "+15551234567#1", nowMs: 1_700_000_000_000 });
  assert.deepEqual(it, {
    PK: "SID#SMabc", SK: "DELIVERY", team_id: "t1", phone: "+15551234567",
    conv_pk: "TEAM#t1#CONV", conv_sk: "+15551234567#1", created_at: 1_700_000_000_000,
    expires_at: 1_700_000_000 + 7 * 86_400,
  });
  assert.equal(SENDER_TTL_S, 7 * 86_400);
});
test("deliveryLookupItem: no CONV row (outbox flush) → null pointers; nulls never become undefined", () => {
  const it = deliveryLookupItem({ sid: "SMabc", teamId: "t1", phone: "+15551234567", nowMs: 1 });
  assert.equal(it.conv_pk, null);
  assert.equal(it.conv_sk, null);
  assert.equal(Object.values(it).includes(undefined), false);
  const bare = deliveryLookupItem({ sid: "SMabc", nowMs: 1 });
  assert.equal(bare.team_id, null);
  assert.equal(bare.phone, null);
});
test("deliveryLookupItem: simulated send / missing SID → null (no callback will ever come)", () => {
  assert.equal(deliveryLookupItem({ sid: "SIM1700000000000000", simulated: true, teamId: "t1" }), null);
  assert.equal(deliveryLookupItem({ sid: undefined, teamId: "t1" }), null);
  assert.equal(deliveryLookupItem({ sid: "", teamId: "t1" }), null);
  assert.equal(deliveryLookupItem(), null);
});
test("lookup key: the ingest webhook and the senders agree byte-for-byte, TTL too", () => {
  assert.deepEqual(deliveryLookupKey("SMabc"), senderLookupKey("SMabc"));
  assert.deepEqual(deliveryLookupKey("SMabc"), { PK: "SID#SMabc", SK: "DELIVERY" });
  assert.equal(DELIVERY_LOOKUP_TTL_S, SENDER_TTL_S);
});
test("missed_call conversationTurnItem: carries twilio_sid for a real send, unchanged shape otherwise", () => {
  const base = conversationTurnItem({ teamId: "t1", phone: "+15551234567", content: "hi", nowMs: 5 });
  assert.equal("twilio_sid" in base, false);
  const real = conversationTurnItem({ teamId: "t1", phone: "+15551234567", content: "hi", nowMs: 5, twilioSid: "SMabc" });
  assert.equal(real.twilio_sid, "SMabc");
  assert.deepEqual({ ...real, twilio_sid: undefined }, { ...base, twilio_sid: undefined });
  assert.equal("twilio_sid" in conversationTurnItem({ teamId: "t1", phone: "p", content: "c", twilioSid: null }), false);
});

// ── Wiring contracts (source-level) ──────────────────────────────────────────
const SENDERS = ["ai", "routing", "escalation", "nurture", "onboarding", "missed_call", "conversation/outbox_flush"];
test("delivery.mjs copies are byte-identical across the 7 senders", () => {
  const canon = read("../lambda_src/ai/delivery.mjs");
  for (const d of SENDERS.slice(1)) {
    assert.equal(read(`../lambda_src/${d}/delivery.mjs`), canon, `${d}/delivery.mjs drifted`);
  }
});
test("every sender imports withStatusCallback and passes it on every real send", () => {
  for (const d of SENDERS) {
    const src = read(`../lambda_src/${d}/index.mjs`);
    assert.ok(/import \{[^}]*withStatusCallback[^}]*\} from "\.\/delivery\.mjs"/.test(src), `${d}: delivery.mjs not imported`);
    const sends = src.match(/client\.messages\.create\(/g) ?? [];
    const withCb = src.match(/client\.messages\.create\(withStatusCallback\(m, process\.env\.API_BASE_URL\)\)/g) ?? [];
    assert.ok(sends.length >= 1, `${d}: no send`);
    assert.equal(withCb.length, sends.length, `${d}: a real send lacks the statusCallback`);
  }
});
test("the CONV-writing senders (ai, missed_call, outbox_flush) write the SID lookup item next to the send", () => {
  for (const d of ["ai", "missed_call", "conversation/outbox_flush"]) {
    const src = read(`../lambda_src/${d}/index.mjs`);
    assert.ok(src.includes("deliveryLookupItem({"), `${d}: no SID lookup write`);
  }
  const ai = read("../lambda_src/ai/index.mjs");
  assert.ok(ai.includes("twilio_sid: sent.sid"), "ai: outbound CONV row does not carry twilio_sid");
  assert.ok(read("../lambda_src/missed_call/index.mjs").includes("twilioSid: sent?.simulated ? null : sent?.sid"), "missed_call: turn row does not carry twilio_sid");
});
test("ingest dispatches the status route before the inbound SMS route and both share one signature gate", () => {
  const src = read("../lambda_src/ingest/index.mjs");
  assert.ok(src.includes("if (isStatusRoute(event)) return twilioStatusHandler(event);"));
  assert.ok(src.indexOf("isStatusRoute(event)") < src.indexOf('event.routeKey === "POST /v1/webhook/twilio"'));
  assert.equal((src.match(/twilio\.validateRequest/g) ?? []).length, 1, "signature validation must live in exactly one place");
  assert.equal((src.match(/await validateTwilioEvent\(event\)/g) ?? []).length, 2, "both webhooks use the shared gate");
  assert.ok(src.includes('event: "SMS_DELIVERY_FAILED"'));
  assert.ok(src.includes("ConditionalCheckFailedException"), "stale/duplicate callbacks must be no-ops");
  assert.ok(src.includes('IndexName:                 "twilio-number-index"'), "team fallback via the number GSI");
});

// ── Terraform wiring ─────────────────────────────────────────────────────────
test("terraform: status route on the ingest integration, metric filter + alarm on the ingest log group → alerts topic", () => {
  const api = read("../apigateway.tf");
  const route = api.slice(api.indexOf('resource "aws_apigatewayv2_route" "ingest_twilio_status"'));
  assert.ok(route.length > 0, "route resource missing");
  assert.ok(route.includes('route_key = "POST /v1/webhook/twilio/status"'));
  assert.ok(route.includes("integrations/${aws_apigatewayv2_integration.ingest.id}"));
  assert.ok(api.includes("ingest           = \"ingest\""), "ingest invoke permission (apigw_invoke) must stay");

  const cw = read("../cloudwatch_alarms.tf");
  const filter = cw.slice(cw.indexOf('resource "aws_cloudwatch_log_metric_filter" "sms_delivery_failed"'), cw.indexOf('resource "aws_cloudwatch_metric_alarm" "sms_delivery_failed"'));
  assert.ok(filter.includes('pattern        = "{ $.event = \\"SMS_DELIVERY_FAILED\\" }"'));
  assert.ok(filter.includes('log_group_name = "/aws/lambda/${local.prefix}-ingest"'));
  assert.ok(filter.includes('name          = "SmsDeliveryFailedCount"'));
  const alarm = cw.slice(cw.indexOf('resource "aws_cloudwatch_metric_alarm" "sms_delivery_failed"'));
  const alarmBody = alarm.slice(0, alarm.indexOf("\n}\n"));
  assert.ok(alarmBody.includes('metric_name         = "SmsDeliveryFailedCount"'));
  assert.ok(alarmBody.includes("period              = 300"));
  assert.ok(alarmBody.includes("threshold           = 1"));
  assert.ok(alarmBody.includes('comparison_operator = "GreaterThanOrEqualToThreshold"'));
  assert.ok(alarmBody.includes('treat_missing_data  = "notBreaching"'));
  assert.ok(alarmBody.includes("alarm_actions       = [aws_sns_topic.alerts.arn]"));
  // Filter namespace and alarm namespace must match or the alarm never fires.
  const ns = (s) => /namespace\s*=\s*"([^"]+)"/.exec(s)?.[1];
  assert.equal(ns(filter), ns(alarmBody));
});
