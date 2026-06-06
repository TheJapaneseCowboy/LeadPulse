// functions/waitlist/index.mjs  (handler = index.handler)
// Stores a waitlist / SMS opt-in contact + its consent audit trail in the
// dedicated waitlist table. Run `npm install @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb`
// in this folder so the SDK ships in the bundle.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const reply = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const handler = async (event) => {
  try {
    const b = JSON.parse(event.body ?? "{}");
    const email = (b.email || "").trim().toLowerCase();
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

    // Require all fields AND an affirmative consent flag (no consent -> no record).
    if (!b.name || !emailOk || !b.phone || b.consent !== true) {
      return reply(400, { error: "Name, valid email, phone, and consent are required" });
    }

    const now = new Date().toISOString();
    await ddb.send(new PutCommand({
      TableName: process.env.WAITLIST_TABLE,
      Item: {
        email,                                  // partition key (one record per contact)
        gsi_all: "CONTACT",                     // shared GSI partition for time-ordered export
        created_at: now,                        // GSI sort key
        name: b.name,
        phone: b.phone,
        status: "subscribed",
        // --- consent audit trail (TCPA proof) ---
        consent: true,
        consent_text: b.consent_text,
        consented_at: b.consented_at || now,
        source: b.source,
        ip: event.requestContext?.http?.sourceIp,
        user_agent: event.headers?.["user-agent"],
      },
      // Re-signup with the same email overwrites (refreshes) the record — idempotent.
    }));

    return reply(200, { ok: true });
  } catch (err) {
    console.error("waitlist_error", err.message);
    return reply(500, { error: "Could not save your signup" });
  }
};
