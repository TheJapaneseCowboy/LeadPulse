/**
 * MISSED-CALL LAMBDA — Twilio voice webhook (KAN-59 / KAN-60 / KAN-61)
 *
 * Wire this to POST /v1/webhook/twilio/voice in API Gateway (public route,
 * Twilio signature validated in-handler — same pattern as POST /v1/webhook/twilio).
 * The tenant's Twilio number points its voiceUrl here (stripe_webhook sets it
 * at purchase via TWILIO_VOICE_WEBHOOK_URL; existing numbers need a backfill).
 *
 * Flow (all decision logic lives in pure, tested sibling modules):
 *   1. Validate the Twilio signature (signature.mjs — byte-equivalent to
 *      twilio.validateRequest, pure so the reject path is unit-tested). 403 +
 *      logged event on failure.
 *   2. Classify the event (classify.mjs): initial inbound voice request or a
 *      no-answer/busy/failed status → missed; answered/completed → no action.
 *   3. Resolve the tenant from the called number via the twilio-number-index
 *      GSI (projection ALL → the query returns TEAM METADATA itself). Unknown
 *      numbers are logged and dropped safely.
 *   4. Respond TwiML for the live leg (twiml.mjs greeting + hangup).
 *   5. CallSid idempotency marker — Twilio retries / voice+status double-fire
 *      never double-text.
 *   6. Suppression + quiet-hours decision (records.mjs): opted-out callers get
 *      NOTHING; quiet-hours calls defer to SYS#OUTBOX (existing outbox_flush
 *      delivers ~08:05 local); otherwise send the templated text now.
 *   7. Consent record with basis "inbound_call" + CallSid event ref for every
 *      texted caller (consent.mjs — KAN-25 builder).
 *   8. Persist the canonical LEAD row + the assistant CONV turn so the caller's
 *      reply enters the existing AI conversation loop (ingest twilioHandler →
 *      lead queue → ai lambda) with context and no duplicate disclosure.
 *
 * Law 1/8: team identity comes from the called number's METADATA row only.
 * Law 7: PII masked before any log write.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";                                   // outbound REST send only
import { makeSmsSender } from "./sms_provider.mjs";            // provider boundary: simulated tenants never reach a carrier (pure, tested)
import { withStatusCallback, deliveryLookupItem } from "./delivery.mjs";   // Twilio statusCallback + SID#<sid> lookup for delivery status (pure, tested)
import { isValidTwilioSignature } from "./signature.mjs";      // pure, tested (KAN-60)
import { classifyCall, isTextableCaller } from "./classify.mjs"; // pure, tested (KAN-60)
import { voiceGreetingTwiml, emptyTwiml } from "./twiml.mjs";  // pure, tested (KAN-60)
import { buildMissedCallSms } from "./template.mjs";           // pure, tested (KAN-61)
import { buildConsentRecord } from "./consent.mjs";            // KAN-25 builder (drift-guarded copy)
import {                                                       // pure, tested (KAN-60/61)
  textBackDecision, outboxItem, callEventDedupItem,
  missedCallLeadItem, conversationTurnItem,
  MISSED_CALL_SOURCE, CONSENT_BASIS_INBOUND_CALL,
} from "./records.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

// 5-minute Twilio secret cache (Law 3) — same pattern as ingest/outbox_flush.
let _sec = null, _exp = 0;
async function getTwilioSecret() {
  if (_sec && Date.now() < _exp) return _sec;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }));
  if (!r.SecretString) throw new Error("Twilio secret missing — failing closed");
  _sec = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _sec;
}

// Law 7: PII masking.
function log(level, event, data = {}) {
  const safe = {
    ...data,
    phone: data.phone ? `***${String(data.phone).slice(-4)}` : undefined,
    to:    data.to    ? `***${String(data.to).slice(-4)}`    : undefined,
  };
  console.log(JSON.stringify({ level, event, ...safe, ts: Date.now() }));
}

const twimlRes = (body) => ({ statusCode: 200, headers: { "Content-Type": "text/xml" }, body });

export const handler = async (event) => {
  try {
    // 1 — validate the Twilio signature before reading ANY payload content
    // (Law 4). Inbound validation uses the Auth Token, not the API key.
    const secrets   = await getTwilioSecret();
    const authToken = secrets.authToken;

    const sig    = event.headers?.["x-twilio-signature"] ?? event.headers?.["X-Twilio-Signature"] ?? "";
    const url    = `https://${event.requestContext?.domainName}${event.rawPath}`;
    // API GW HTTP APIs base64-encode form bodies (see ingest twilioHandler,
    // 2026-08-27) — decode before parsing or signature validation always fails.
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? "", "base64").toString("utf8")
      : (event.body ?? "");
    const params = Object.fromEntries(new URLSearchParams(rawBody).entries());

    if (!isValidTwilioSignature(authToken, sig, url, params)) {
      log("WARN", "VOICE_SIG_FAIL", {});
      return res(403);
    }

    const callSid   = params.CallSid;
    const fromPhone = params.From;   // the caller
    const toPhone   = params.To;     // our Twilio number (tells us which team)
    if (!callSid || !fromPhone || !toPhone) return twimlRes(emptyTwiml()); // ping/empty

    // 2 — classify: only missed outcomes proceed (answered call → no action).
    const call = classifyCall(params);
    if (call.outcome !== "missed") {
      log("INFO", "VOICE_NO_ACTION", { outcome: call.outcome, reason: call.reason });
      return twimlRes(emptyTwiml());
    }

    // 3 — resolve the tenant from the called number (twilio-number-index has
    // projection ALL, so the query returns the TEAM METADATA item itself).
    const routingRes = await ddb.send(new QueryCommand({
      TableName:                 process.env.TABLE_NAME,
      IndexName:                 "twilio-number-index",
      KeyConditionExpression:    "twilio_number = :n",
      // SYS#OUTBOX items also carry `twilio_number` (the from-number for the
      // deferred send) and therefore land in this GSI. Without the filter a
      // pending outbox row could be returned instead of TEAM METADATA and the
      // inbound would resolve to teamId "SYS#OUTBOX" (found 2026-09-22).
      FilterExpression:          "SK = :meta",
      ExpressionAttributeValues: { ":n": toPhone, ":meta": "METADATA" },
    }));
    if (!routingRes.Items?.length) {
      log("WARN", "VOICE_UNKNOWN_NUMBER", { to: toPhone });
      return twimlRes(emptyTwiml()); // logged + dropped safely
    }
    const team = routingRes.Items[0];
    if (!team.PK?.startsWith("TEAM#")) throw new Error("TenantViolation"); // Law 8
    const teamId = team.PK.replace("TEAM#", "");

    // 4 — TwiML for the live leg; status callbacks ignore the body.
    const twimlBody = call.respondTwiml ? voiceGreetingTwiml(team.brokerage_name) : emptyTwiml();

    if (team.subscription_status !== "active") { // fail closed, like ingest
      log("INFO", "MISSED_CALL_INACTIVE_TEAM", { teamId });
      return twimlRes(twimlBody);
    }
    if (!isTextableCaller(fromPhone)) { // anonymous/restricted — nothing to text
      log("INFO", "MISSED_CALL_NOT_TEXTABLE", { teamId });
      return twimlRes(twimlBody);
    }

    // 5 — CallSid idempotency (webhook retries + voice/status double-fire).
    const nowMs  = Date.now();
    const marker = callEventDedupItem({ callSid, teamId, nowMs });
    try {
      await ddb.send(new PutCommand({
        TableName: process.env.TABLE_NAME,
        Item: marker,
        ConditionExpression: "attribute_not_exists(PK)",
      }));
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") {
        log("INFO", "MISSED_CALL_DUPLICATE_EVENT", { teamId });
        return twimlRes(twimlBody); // already handled this call
      }
      throw err;
    }

    try {
      // 6 — suppression list first: opted-out callers are NEVER texted. Then
      // the takeover pause (T2): an agent texting this lead from Follow Up
      // Boss owns the thread; the AI text-back would talk over them.
      const [optOut, paused] = await Promise.all([
        ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}#OPTOUT`, SK: fromPhone } })),
        ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}#PAUSE`,  SK: fromPhone } })),
      ]);
      const decision = textBackDecision({ phone: fromPhone, optedOut: !!optOut.Item, paused: !!paused.Item, nowMs });
      if (decision.action === "suppress") {
        log("INFO", decision.reason === "paused" ? "MISSED_CALL_SUPPRESSED_PAUSED" : "MISSED_CALL_SUPPRESSED_OPTOUT", { teamId });
        return twimlRes(twimlBody); // no consent record, no send — nothing
      }

      // First contact = no prior assistant turn for this team+phone (the same
      // check the AI lambda applies) → append the opt-out disclosure (KAN-61).
      const convPK  = `TEAM#${teamId}#CONV`;
      const histRes = await ddb.send(new QueryCommand({
        TableName: process.env.TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": convPK, ":sk": `${fromPhone}#` },
      }));
      const isFirstContact = !(histRes.Items ?? []).some((m) => m.role === "assistant");

      const smsBody = buildMissedCallSms({ brokerageName: team.brokerage_name, isFirstContact });

      // Canonical LEAD row (same shape ingest writes) so the reply joins the
      // standard loop. Conditional: a caller who is already a lead keeps their
      // existing row + routing_status untouched.
      try {
        await ddb.send(new PutCommand({
          TableName: process.env.TABLE_NAME,
          Item: missedCallLeadItem({ teamId, phone: fromPhone, nowMs }),
          ConditionExpression: "attribute_not_exists(PK)",
        }));
        // KAN-69: lifetime counter — non-fatal, only bumped for a NEW lead row.
        await ddb.send(new UpdateCommand({
          TableName: process.env.TABLE_NAME,
          Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
          UpdateExpression: "ADD leads_received_total :one",
          ExpressionAttributeValues: { ":one": 1 },
        })).catch((e) => log("WARN", "LEAD_COUNTER_FAIL", { teamId, error: e.message }));
      } catch (err) {
        if (err.name !== "ConditionalCheckFailedException") throw err;
      }

      // 7 — consent record for every texted caller (sent OR deferred): basis
      // "inbound_call", Twilio Call SID as the inbound event reference (KAN-61).
      await ddb.send(new PutCommand({
        TableName: process.env.CONSENT_TABLE,
        Item: buildConsentRecord({
          teamId,
          leadId: `LEAD#${fromPhone}`,
          phone: fromPhone,
          source: MISSED_CALL_SOURCE,
          basis: CONSENT_BASIS_INBOUND_CALL,
          eventRef: callSid,
          agentAttested: true,
          nowMs,
        }),
      }));

      // 8 — quiet hours → SYS#OUTBOX (existing outbox_flush delivers + re-checks
      // opt-out at send time); otherwise send the templated text-back now.
      let sent = null;   // send result (carries the Twilio SID) — null when deferred
      if (decision.action === "defer") {
        await ddb.send(new PutCommand({
          TableName: process.env.TABLE_NAME,
          Item: outboxItem({ teamId, phone: fromPhone, body: smsBody, twilioNumber: team.twilio_number, nowMs }),
        }));
        log("INFO", "MISSED_CALL_SMS_DEFERRED", { teamId, due_at: decision.dueISO });
      } else {
        // TWILIO API-KEY AUTH — same 3-argument constructor as the ai lambda.
        const client = twilio(secrets.apiKeySid, secrets.apiKeySecret, { accountSid: secrets.accountSid });
        const sendSms = makeSmsSender({
          sendReal: (m) => client.messages.create(withStatusCallback(m, process.env.API_BASE_URL)),
          putSim:   (Item) => ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item })),
          log: (o) => console.log(JSON.stringify(o)),
        });
        sent = await sendSms({ team, teamId, body: smsBody, from: team.twilio_number, to: fromPhone, purpose: "lead" });
        log("INFO", "MISSED_CALL_SMS_SENT", { teamId });
      }

      // Persist the text-back as the assistant turn: the caller's reply then
      // enters the existing AI loop with context, and the AI's own first-contact
      // check sees a prior assistant turn → the disclosure is never repeated.
      const turn = conversationTurnItem({ teamId, phone: fromPhone, content: smsBody, nowMs, twilioSid: sent?.simulated ? null : sent?.sid });
      await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: turn }));

      // SID#<sid> → CONV row lookup for the delivery-status webhook (7-day TTL). Best-effort.
      const lookup = deliveryLookupItem({ sid: sent?.sid, simulated: sent?.simulated, teamId, phone: fromPhone, convPK: turn.PK, convSK: turn.SK, nowMs });
      if (lookup) await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: lookup }))
        .catch((e) => log("WARN", "DELIVERY_LOOKUP_WRITE_FAIL", { teamId, error: e.message }));

      return twimlRes(twimlBody);
    } catch (err) {
      // Release the CallSid marker so a Twilio retry can re-attempt the
      // text-back — otherwise a transient failure would eat the lead.
      await ddb.send(new DeleteCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: marker.PK, SK: marker.SK },
      })).catch(() => {});
      throw err;
    }
  } catch (err) {
    console.log(JSON.stringify({ level: "ERROR", event: "MISSED_CALL_ERROR", error: err.message, ts: Date.now() }));
    return res(500);
  }
};

function res(code, body = "") {
  return { statusCode: code, headers: { "content-type": "text/plain" }, body: String(body) };
}
