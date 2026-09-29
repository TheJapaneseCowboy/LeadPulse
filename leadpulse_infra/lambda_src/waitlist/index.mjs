// lambda_src/waitlist/index.mjs  (handler = index.handler)
// Stores a waitlist contact + optional SMS-consent audit trail.
// SMS consent is OPTIONAL and never required to join — required only to enable SMS.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { foundersRemaining } from "./founders_view.mjs";   // pure, tested

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const reply = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 60s in-memory cache: the public counter is hit on every homepage load and
// must never let page traffic hammer DynamoDB. Staleness of a minute is fine
// for a scarcity display; checkout re-verifies against the live counter.
let _counterCache = null, _counterExp = 0;

export const handler = async (event) => {
  // ── Public founders counter (GET /v1/waitlist/founders) ────────────────────
  if (event.requestContext?.http?.method === "GET" ||
      event.routeKey === "GET /v1/waitlist/founders") {
    try {
      if (!_counterCache || Date.now() > _counterExp) {
        const r = await ddb.send(new GetCommand({
          TableName: process.env.MAIN_TABLE,
          Key: { PK: "SYS#FOUNDERS", SK: "COUNTER" },
        }));
        _counterCache = {
          ...foundersRemaining(r.Item),
          // Single public config read for the marketing site: the pricing
          // pages disable their subscribe CTAs while checkout is paused.
          paused: process.env.CHECKOUT_PAUSED === "true",
        };
        _counterExp   = Date.now() + 60_000;
      }
      return reply(200, _counterCache);
    } catch (err) {
      console.error("founders_counter_error", err.message);
      // Fail closed for a scarcity display: no data -> claim nothing.
      return reply(200, { remaining: 0, limit: 0 });
    }
  }

  try {
    const b = JSON.parse(event.body ?? "{}");
    const name = (b.name || "").trim();
    const email = (b.email || "").trim().toLowerCase();
    const phone = (b.phone || "").trim();
    const consent = b.consent === true;

    // Service requires only name + valid email. Consent is NOT a condition.
    if (!name || !EMAIL_RE.test(email)) {
      return reply(400, { error: "Name and a valid email are required." });
    }
    // A phone number is only needed when the user opted into SMS.
    if (consent && !phone) {
      return reply(400, { error: "A mobile number is required to receive SMS." });
    }

    const now = new Date().toISOString();
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: {
        email,                       // PK — one record per contact (re-signup refreshes)
        gsi_all: "CONTACT",          // GSI partition for time-ordered export
        created_at: now,             // GSI sort key
        name,
        phone: phone || undefined,   // dropped if empty (removeUndefinedValues)
        status: consent ? "sms_opted_in" : "waitlist_only",
        sms_consent: consent,        // always stored, true or false
        // consent audit trail — only when they actually opted in (TCPA proof)
        consent_text: consent ? b.consent_text : undefined,
        consented_at: consent ? (b.consented_at || now) : undefined,
        source: b.source,
        ip: event.requestContext?.http?.sourceIp,
        user_agent: event.headers?.["user-agent"],
        updated_at: now,
      },
    }));

    return reply(200, { ok: true });
  } catch (err) {
    console.error("waitlist_error", err.message);
    return reply(500, { error: "Could not save your signup" });
  }
};