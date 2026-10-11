/**
 * INGEST LAMBDA
 * Security Spec §5: HMAC-SHA256 per-team validation, timestamp freshness,
 * nonce dedup, lead dedup by phone hash.
 * Law 1: team_id ALWAYS from URL path — never from request body.
 * Law 4: Validate before reading ANY payload content.
 * Law 7: PII masked before any log write.
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: Secret ARN was constructed as:
 *         `...${process.env.AWS_ACCOUNT_ID ?? data.account}:secret:...`
 *         `data` was not defined at that point in the code (the payload
 *         hadn't been parsed yet). This threw ReferenceError on every
 *         execution where AWS_ACCOUNT_ID was not set as an env var,
 *         causing every webhook call to return 500.
 *         Fixed: use the secret NAME directly. Secrets Manager resolves
 *         by name without requiring the full ARN.
 *
 * FIX 2: twilioHandler was exported but never wired to an API Gateway route
 *         in Terraform, meaning inbound SMS replies from leads had no
 *         entry point into the system. The AI conversation loop only worked
 *         for the first outbound message — no replies were ever processed.
 *         Fixed: implemented twilioHandler with Twilio signature validation
 *         and SQS enqueue. Wire this to POST /v1/webhook/twilio in API GW.
 *
 * FIX 3: twilioHandler was previously just `return res(200, "ok")` — a stub
 *         that silently dropped every lead reply. Now it:
 *         (a) validates Twilio signature,
 *         (b) resolves team_id from the destination Twilio number via DDB,
 *         (c) enqueues the lead reply to the same LEAD_QUEUE as new leads.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBClient }         from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import twilio from "twilio";
import { isOptOut } from "./optout.mjs";            // TCPA opt-out keywords (pure, tested)
import { buildConsentRecord } from "./consent.mjs"; // consent provenance (KAN-25, pure/tested)
import {                                            // security helpers (KAN-66, pure/tested)
  verifyWebhookSignature, isFresh, hasConsent,
  nonceKey, dedupKey, replyAction, replyGate, suppressionItem, resubscribeEvidenceItem,
} from "./security.mjs";
import { evaluateSourceConsent } from "./consent_policy.mjs"; // per-source consent policy (KAN-62, pure/tested)
import {                                            // Twilio delivery-status webhook (pure/tested)
  isStatusRoute, verifyTwilioEvent, parseStatusCallback, isDeliveryFailure,
  deliveryLookupKey, deliveryUpdateParams, DELIVERY_LOOKUP_TTL_S,
} from "./delivery_status.mjs";

const sqs = new SQSClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

// 5-minute secret cache (Law 3).
const secretCache = new Map();
let cacheExpiry   = 0;

// FIX 1 — getSecret now accepts a NAME (not a full ARN).
//          Secrets Manager resolves by name; no account ID required.
async function getSecret(name) {
  if (Date.now() > cacheExpiry) { secretCache.clear(); cacheExpiry = Date.now() + 300_000; }
  if (!secretCache.has(name)) {
    const r = await sm.send(new GetSecretValueCommand({ SecretId: name }));
    if (!r.SecretString) throw new Error(`Secret ${name} missing — failing closed`);
    secretCache.set(name, JSON.parse(r.SecretString));
  }
  return secretCache.get(name);
}

// Law 7: PII masking.
function log(level, event, data = {}) {
  const safe = {
    ...data,
    phone:   data.phone  ? `***${String(data.phone).slice(-4)}`          : undefined,
    email:   data.email  ? `${data.email[0]}***@***.***`                 : undefined,
    name:    data.name   ? data.name.split(" ").map(n => n[0]).join(".") : undefined,
    body:    undefined,
    content: undefined,
  };
  console.log(JSON.stringify({ level, event, ...safe, ts: Date.now() }));
}

// ── MAIN WEBHOOK HANDLER (external lead sources: Zillow, Facebook, website) ──
export const handler = async (event) => {
  // D-1 — inbound Twilio SMS replies arrive on POST /v1/webhook/twilio, which has
  // NO {teamId} path param. Without this branch they fall through to the lead-source
  // path below, fail the teamId check, and 401 — silently dropping every lead reply.
  // Route-key match is exact; rawPath is the fallback for direct invokes.
  if (isStatusRoute(event)) return twilioStatusHandler(event);   // POST /v1/webhook/twilio/status
  if (event.routeKey === "POST /v1/webhook/twilio" ||
      event.rawPath?.endsWith("/v1/webhook/twilio")) {
    return twilioHandler(event);
  }

  try {
    // Law 1: team_id from URL path ONLY
    const teamId = event.pathParameters?.teamId;
    if (!teamId) return res(401);

    // FIX 1 — use secret NAME, not broken ARN construction with undefined `data`
    const teamSecret = await getSecret(`leadpulse/webhook/${teamId}`).catch(() => null);
    if (!teamSecret) return res(401);

    // Law 4: HMAC validation before touching any payload (pure, tested — KAN-66)
    const sig = event.headers?.["x-webhook-signature"] ?? "";
    // Defensive base64 handling (JSON normally arrives as text, but the
    // form-encoded lesson of 2026-08-27 says never assume).
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? "", "base64").toString("utf8")
      : (event.body ?? "");
    if (!verifyWebhookSignature(rawBody, sig, teamSecret.hmac_secret)) {
      log("WARN", "WEBHOOK_SIGNATURE_FAIL", { teamId });
      return res(401);
    }

    const payload = JSON.parse(rawBody || "{}");

    // Replay: timestamp freshness (5-min window)
    if (!isFresh(payload.timestamp)) return res(401, "Stale request");

    // Replay: nonce uniqueness (10-min TTL record)
    if (!payload.nonce) return res(400, "Missing nonce");
    const noncePK = nonceKey(teamId, payload.nonce);
    const nonce   = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: noncePK, SK: "NONCE" } }));
    if (nonce.Item) return res(409, "Duplicate request");
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: { PK: noncePK, SK: "NONCE", expires_at: Math.floor(Date.now() / 1000) + 600 },
    }));

    // TCPA hard gate
    if (!hasConsent(payload)) {
      log("WARN", "TCPA_OPTIN_MISSING", { teamId });
      return res(202, "accepted_no_contact");
    }

    // Per-source consent verification (KAN-62): the caller's opted_in boolean
    // alone is no longer trusted. The source must have a registered policy;
    // proof-required sources must carry the verbatim consent text + capture
    // URL, and documented-basis sources must be enabled (terms reviewed).
    // Unregistered sources are rejected — default-deny.
    const consentVerdict = evaluateSourceConsent(payload.source, {
      verbatim: payload.consent_text,
      url:      payload.consent_url,
      ip:       payload.consent_ip,
    });
    if (!consentVerdict.allow) {
      // Alertable: wire a metric filter on event=CONSENT_POLICY_REJECT.
      log("WARN", "CONSENT_POLICY_REJECT", {
        teamId,
        source:  payload.source ?? "unknown",
        reason:  consentVerdict.reason,
        missing: consentVerdict.missing,
      });
      return res(202, "accepted_no_contact"); // same opaque ack as the TCPA gate — no probing
    }

    // Subscription check (fail closed)
    const team = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
    if (!team.Item) return res(401);
    if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation"); // Law 8
    if (team.Item.subscription_status !== "active") return res(402, "Subscription inactive");

    // Lead dedup by phone+email hash (48-hr TTL) — pure key derivation (KAN-66)
    const dedupPK = dedupKey(teamId, payload.phone, payload.email);
    const dedup   = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: dedupPK, SK: "DEDUP" } }));
    if (dedup.Item) { log("INFO", "LEAD_DEDUP_SKIP", { teamId }); return res(200, "deduplicated"); }
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: { PK: dedupPK, SK: "DEDUP", expires_at: Math.floor(Date.now() / 1000) + 172_800 },
    }));

    // ── D-3: persist the canonical LEAD record ───────────────────────────────
    // lead_id is DETERMINISTIC from the phone, so every downstream stage
    // (ai → routing → escalation → dashboard claim) derives the SAME key without
    // having to carry the id through the reply path (Twilio replies don't carry it).
    // PK/SK match the existing read sites: escalation GetCommand + dashboard
    // claim/list (PK = TEAM#<id>#LEAD, SK = LEAD#<phone>, status = routing_status).
    const nowIso = new Date().toISOString();
    const leadId = `LEAD#${payload.phone}`;
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: {
        PK:               `TEAM#${teamId}#LEAD`,
        SK:               leadId,
        lead_id:          leadId,
        team_id:          teamId,
        phone:            payload.phone,
        name:             payload.name             ?? null,
        email:            payload.email            ?? null,
        source:           payload.source           ?? "unknown",
        property_address: payload.property_address ?? null,
        price:            payload.price            ?? null,
        routing_status:   "PENDING",
        created_at:       nowIso,
        updated_at:       nowIso,
        // lead-status-index (gsi1): per-team recency feed; previously inert.
        gsi1pk:           `TEAM#${teamId}#LEAD`,
        gsi1sk:           nowIso,
        expires_at:       Math.floor(Date.now() / 1000) + 15_552_000, // 180-day hot window (KAN-69; archived to S3 on expiry)
      },
    }));

    // KAN-69: lifetime counter — the dashboard "leads received" tile must not
    // decrease when leads age out of the 180-day hot window. Non-fatal.
    await ddb.send(new UpdateCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      UpdateExpression: "ADD leads_received_total :one",
      ExpressionAttributeValues: { ":one": 1 },
    })).catch((e) => log("WARN", "LEAD_COUNTER_FAIL", { teamId, error: e.message }));

    // Consent provenance (KAN-25/KAN-62): the consent basis now comes from the
    // source's registered policy, and the proof (verbatim text / IP / URL) is
    // the evidence that policy verified above.
    await ddb.send(new PutCommand({
      TableName: process.env.CONSENT_TABLE,
      Item: buildConsentRecord({
        teamId, leadId, phone: payload.phone, source: payload.source ?? "unknown",
        basis: consentVerdict.basis,
        verbatim: consentVerdict.proof?.verbatim ?? null,
        ip: consentVerdict.proof?.ip ?? null,
        url: consentVerdict.proof?.url ?? null,
        agentAttested: true,
      }),
    }));

    // Enqueue — team_id from path, body team_id ignored (Law 1)
    const normalized = {
      team_id:          teamId,
      lead_id:          leadId,                 // D-3: canonical id carried to ai
      phone:            payload.phone,
      name:             payload.name            ?? null,
      email:            payload.email           ?? null,
      source:           payload.source          ?? "unknown",
      property_address: payload.property_address ?? null,
      price:            payload.price           ?? null,
      opted_in:         true,
      received_at:      new Date().toISOString(),
      is_new_lead:      true,                   // distinguishes new lead from reply
    };

    await sqs.send(new SendMessageCommand({
      QueueUrl:    process.env.LEAD_QUEUE_URL,
      MessageBody: JSON.stringify(normalized),
    }));

    log("INFO", "LEAD_QUEUED", { teamId });
    return res(200, "ok");

  } catch (err) {
    log("ERROR", "INGEST_ERROR", { error: err.message });
    return res(500);
  }
};

// ── Twilio signature gate (shared by the inbound SMS + delivery-status webhooks) ──
// Validates X-Twilio-Signature against the Auth Token (not the API key) before
// any message content is read. Parses the application/x-www-form-urlencoded
// body: API GW HTTP APIs deliver form-encoded bodies BASE64-encoded
// (isBase64Encoded=true) — parsing raw base64 made every real inbound SMS fail
// signature validation (TWILIO_SIG_FAIL, found 2026-08-27 UAT). The decoding
// + injectable check live in delivery_status.mjs (pure, tested).
async function validateTwilioEvent(event) {
  const twilioSecrets = await getSecret(process.env.SECRET_TWILIO);  // env-scoped ARN (per-environment secret)
  return verifyTwilioEvent(event, twilioSecrets.authToken, twilio.validateRequest);
}

// ── FIX 2+3: TWILIO INBOUND SMS HANDLER ──────────────────────────────────────
// Wire this to POST /v1/webhook/twilio in API Gateway.
// Called when a lead replies to an AI message.
// Previously a stub that returned 200 and dropped every reply.
export const twilioHandler = async (event) => {
  try {
    // FIX 2 — validate Twilio signature before processing any message content
    const { ok: isValid, params } = await validateTwilioEvent(event);
    if (!isValid) {
      console.log(JSON.stringify({ level: "WARN", event: "TWILIO_SIG_FAIL", ts: Date.now() }));
      return res(403);
    }

    const fromPhone = params.From;   // lead's phone number
    const toPhone   = params.To;     // our Twilio number (tells us which team)
    const body      = params.Body;   // the lead's reply text

    if (!fromPhone || !toPhone || !body) return res(200, "ok");  // ping/empty

    // FIX 3 — resolve team from destination Twilio number via phone routing index
    // The phone routing record maps our Twilio number → team_id
    const routingRes = await ddb.send(new QueryCommand({
      TableName:                 process.env.TABLE_NAME,
      IndexName:                 "twilio-number-index",       // GSI: twilio_number → PK
      KeyConditionExpression:    "twilio_number = :n",
      // SYS#OUTBOX items also carry `twilio_number` (the from-number for the
      // deferred send) and therefore land in this GSI. Without the filter a
      // pending outbox row could be returned instead of TEAM METADATA and the
      // inbound would resolve to teamId "SYS#OUTBOX" (found 2026-09-22).
      FilterExpression:          "SK = :meta",
      ExpressionAttributeValues: { ":n": toPhone, ":meta": "METADATA" },
    }));

    if (!routingRes.Items?.length) {
      console.log(JSON.stringify({ level: "WARN", event: "TWILIO_UNKNOWN_NUMBER", to: toPhone, ts: Date.now() }));
      return res(200, "ok");
    }

    if (!routingRes.Items[0].PK?.startsWith("TEAM#")) throw new Error("TenantViolation"); // Law 8
    const teamId = routingRes.Items[0].PK.replace("TEAM#", "");
    const source = routingRes.Items[0].source ?? "unknown";  // "zillow", "facebook", etc.

    // ── TCPA opt-out / opt-in (KAN-15) ───────────────────────────────────────
    // Decision logic is pure + tested (security.mjs replyAction, KAN-66).
    // The opt-out state Get is skipped for STOP messages: replyAction returns
    // "suppress" for STOP-family keywords regardless of prior state.
    const twiml = { statusCode: 200, headers: { "Content-Type": "text/xml" }, body: "<Response></Response>" };

    let action;
    if (isOptOut(body)) {
      action = "suppress";
    } else {
      const optState = await ddb.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}#OPTOUT`, SK: fromPhone },
      }));
      action = replyAction(body, !!optState.Item);
    }

    if (action === "suppress") {
      const ts = new Date().toISOString();
      // Fast-lookup marker the AI + outbox flush both honor.
      await ddb.send(new PutCommand({
        TableName: process.env.TABLE_NAME,
        Item: suppressionItem(teamId, fromPhone, ts),
      }));
      // Mirror onto the LEAD row so nurture/dashboard see it too (row may not exist).
      await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${fromPhone}` },
        UpdateExpression: "SET opted_in = :f, updated_at = :t",
        ExpressionAttributeValues: { ":f": false, ":t": ts },
      })).catch(() => {});
      console.log(JSON.stringify({ level: "INFO", event: "LEAD_OPTOUT", ts: Date.now() }));
      return twiml; // do NOT enqueue — Twilio sends the standard STOP confirmation
    }

    if (action === "resubscribe") {
      const ts = new Date().toISOString();
      // Evidence FIRST, and fatal: the legal page promises a lead is re-contacted
      // only on a documented new opt-in. If this write fails the catch below
      // returns 500 and the suppression marker stays in place (fail closed).
      await ddb.send(new PutCommand({
        TableName: process.env.CONSENT_TABLE,
        Item: resubscribeEvidenceItem({ teamId, phone: fromPhone, body, sid: params.MessageSid ?? params.SmsMessageSid ?? null }),
      }));
      await ddb.send(new DeleteCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}#OPTOUT`, SK: fromPhone },
      })).catch(() => {});
      await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${fromPhone}` },
        UpdateExpression: "SET opted_in = :t2, updated_at = :t",
        ExpressionAttributeValues: { ":t2": true, ":t": ts },
      })).catch(() => {});
      console.log(JSON.stringify({ level: "INFO", event: "LEAD_OPTIN", ts: Date.now() }));
      return twiml;
    }

    if (action === "drop") {
      // Still opted out — drop silently, never engage.
      console.log(JSON.stringify({ level: "INFO", event: "LEAD_OPTOUT_DROP", ts: Date.now() }));
      return twiml;
    }

    // Reply gate (launch hardening): only live tenants, only known leads.
    // Runs AFTER the STOP/START handling above so opt-outs are always honored.
    // The GSI hit is METADATA (projection ALL), so no extra read for the team.
    const leadRow = await ddb.send(new GetCommand({
      TableName: process.env.TABLE_NAME,
      Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${fromPhone}` },
      ProjectionExpression: "PK",
    }));
    const gate = replyGate({ team: routingRes.Items[0], leadItem: leadRow.Item });
    if (!gate.allow) {
      log("WARN", "TWILIO_REPLY_REJECTED", { reason: gate.reason, teamId, phone: fromPhone }); // Law 7: masked
      return twiml; // silent: no AI turn, no consent record, no spend
    }

    // Enqueue the reply into the same lead queue — AI Lambda handles it
    await sqs.send(new SendMessageCommand({
      QueueUrl:    process.env.LEAD_QUEUE_URL,
      MessageBody: JSON.stringify({
        team_id:     teamId,
        phone:       fromPhone,
        raw_message: body,           // the actual reply text sent to Claude as role="user"
        source,
        is_new_lead: false,          // this is a reply, not a new lead
        received_at: new Date().toISOString(),
      }),
    }));

    // Twilio expects a TwiML response (empty is fine — we reply via the REST API)
    return {
      statusCode: 200,
      headers: { "Content-Type": "text/xml" },
      body: "<Response></Response>",
    };

  } catch (err) {
    console.log(JSON.stringify({ level: "ERROR", event: "TWILIO_INBOUND_ERROR", error: err.message, ts: Date.now() }));
    return res(500);
  }
};

// ── TWILIO DELIVERY-STATUS WEBHOOK ───────────────────────────────────────────
// POST /v1/webhook/twilio/status — every real send carries this statusCallback
// (delivery.mjs withStatusCallback in each sender). Records the carrier outcome
// on the message's CONV row (via the SID#<sid> lookup the sender wrote) or on
// the lookup item itself when no row is known (deferred / agent texts), and
// emits SMS_DELIVERY_FAILED (alarmed) for failed/undelivered. Always 200 after
// the signature gate: Twilio retries non-2xx and would re-deliver duplicates.
export const twilioStatusHandler = async (event) => {
  let gate;
  try {
    gate = await validateTwilioEvent(event);
  } catch (err) {
    // Secret unavailable → cannot validate → 500 (Twilio retries later; nothing was read).
    console.log(JSON.stringify({ level: "ERROR", event: "TWILIO_STATUS_ERROR", error: err.message, ts: Date.now() }));
    return res(500);
  }
  const { ok: isValid, params } = gate;
  if (!isValid) {
    console.log(JSON.stringify({ level: "WARN", event: "TWILIO_SIG_FAIL", route: "status", ts: Date.now() }));
    return res(403);
  }

  const cb = parseStatusCallback(params);
  if (!cb) {
    console.log(JSON.stringify({ level: "INFO", event: "SMS_DELIVERY_STATUS_IGNORED", reason: "missing_sid_or_status", ts: Date.now() }));
    return res(200, "ok");
  }
  const toSuffix = String(cb.to ?? "").slice(-4);
  const nowMs    = Date.now();
  let teamId = null, applied = false;

  try {
    // 1 — SID lookup written at send time (ai / missed_call / outbox_flush).
    const lookupKey = deliveryLookupKey(cb.sid);
    const lookup    = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: lookupKey }));
    teamId = lookup.Item?.team_id ?? null;

    // 2 — No lookup (agent/broker texts from routing, escalation, nurture,
    //     onboarding): resolve the tenant from OUR number via the same GSI the
    //     inbound handler uses. Platform-number sends resolve to no tenant.
    if (!teamId && cb.from) {
      const r = await ddb.send(new QueryCommand({
        TableName:                 process.env.TABLE_NAME,
        IndexName:                 "twilio-number-index",
        KeyConditionExpression:    "twilio_number = :n",
        FilterExpression:          "SK = :meta",
        ExpressionAttributeValues: { ":n": cb.from, ":meta": "METADATA" },
      }));
      const pk = r.Items?.[0]?.PK;
      if (pk?.startsWith("TEAM#")) teamId = pk.replace("TEAM#", "");
    }

    // 3 — Conditional record: CONV row when known, else the lookup item (upsert,
    //     7-day TTL). Never moves backwards, never overwrites a terminal state.
    const onConv = !!(lookup.Item?.conv_pk && lookup.Item?.conv_sk);
    const update = deliveryUpdateParams({
      tableName: process.env.TABLE_NAME,
      key:       onConv ? { PK: lookup.Item.conv_pk, SK: lookup.Item.conv_sk } : lookupKey,
      status:    cb.status,
      errorCode: cb.errorCode,
      nowIso:    new Date(nowMs).toISOString(),
      teamId:    onConv ? null : teamId,
      expiresAt: onConv ? null : Math.floor(nowMs / 1000) + DELIVERY_LOOKUP_TTL_S,
    });
    if (!update) {
      console.log(JSON.stringify({ level: "INFO", event: "SMS_DELIVERY_STATUS_IGNORED", reason: "unknown_status", status: cb.status, sid: cb.sid, ts: nowMs }));
      return res(200, "ok");
    }
    try {
      await ddb.send(new UpdateCommand(update));
      applied = true;
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
      // Duplicate or out-of-order callback — already at this or a later state.
      console.log(JSON.stringify({ level: "INFO", event: "SMS_DELIVERY_STATUS_STALE", teamId, sid: cb.sid, status: cb.status, ts: nowMs }));
      return res(200, "ok");
    }
  } catch (err) {
    // Twilio must not retry (duplicates) — the failure event below still fires.
    console.log(JSON.stringify({ level: "WARN", event: "SMS_DELIVERY_STATUS_WRITE_FAIL", teamId, sid: cb.sid, status: cb.status, error: err.message, ts: nowMs }));
  }

  if (isDeliveryFailure(cb.status)) {
    // Alertable: cloudwatch_alarms.tf metric filter on event=SMS_DELIVERY_FAILED.
    console.log(JSON.stringify({ level: "ERROR", event: "SMS_DELIVERY_FAILED", teamId, sid: cb.sid, status: cb.status, errorCode: cb.errorCode, to_suffix: toSuffix, ts: nowMs }));
  } else {
    console.log(JSON.stringify({ level: "INFO", event: "SMS_DELIVERY_STATUS", teamId, sid: cb.sid, status: cb.status, applied, ts: nowMs }));
  }
  return res(200, "ok");
};

function res(code, body = "") {
  return { statusCode: code, headers: { "content-type": "text/plain" }, body: String(body) };
}
