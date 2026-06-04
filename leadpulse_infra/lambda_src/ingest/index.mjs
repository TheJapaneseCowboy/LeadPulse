/**
 * INGEST LAMBDA
 * Security Spec §5: HMAC-SHA256 per-team validation, timestamp freshness,
 * nonce dedup, lead dedup by phone hash.
 * Law 1: team_id ALWAYS from URL path — never from request body.
 * Law 4: Validate before reading ANY payload content.
 * Law 7: PII masked before any log write.
 */
import crypto from "crypto";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const sqs = new SQSClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

// 5-minute secret cache (Law 3: fetched at cold-start, never in env vars).
const secretCache = new Map();
let cacheExpiry = 0;
async function getSecret(arn) {
  if (Date.now() > cacheExpiry) { secretCache.clear(); cacheExpiry = Date.now() + 300_000; }
  if (!secretCache.has(arn)) {
    const r = await sm.send(new GetSecretValueCommand({ SecretId: arn }));
    if (!r.SecretString) throw new Error(`Secret ${arn} missing — failing closed`);
    secretCache.set(arn, JSON.parse(r.SecretString));
  }
  return secretCache.get(arn);
}

// Law 7: PII masking — phone last-4, name initials, no email domain.
function log(level, event, data = {}) {
  const safe = {
    ...data,
    phone:   data.phone  ? `***${String(data.phone).slice(-4)}`       : undefined,
    email:   data.email  ? `${data.email[0]}***@***.***`              : undefined,
    name:    data.name   ? data.name.split(" ").map(n => n[0]).join(".") : undefined,
    body:    undefined,
    content: undefined,
  };
  console.log(JSON.stringify({ level, event, ...safe, ts: Date.now() }));
}

export const handler = async (event) => {
  try {
    // ── Law 1: team_id from URL path ONLY ─────────────────────────────────
    const teamId = event.pathParameters?.teamId;
    if (!teamId) return res(401);

    // ── Law 4: HMAC validation before touching any payload ────────────────
    const secretArn = `arn:aws:secretsmanager:${process.env.REGION}:` +
      `${process.env.AWS_ACCOUNT_ID ?? data.account}:secret:leadpulse/webhook/${teamId}`;
    const teamSecret = await getSecret(secretArn).catch(() => null);
    if (!teamSecret) return res(401);

    const sig      = event.headers?.["x-webhook-signature"] ?? "";
    const expected = crypto.createHmac("sha256", teamSecret.hmac_secret)
                           .update(event.body ?? "").digest("hex");
    if (sig.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) {
      log("WARN", "WEBHOOK_SIGNATURE_FAIL", { teamId });
      return res(401);
    }

    const payload = JSON.parse(event.body ?? "{}");

    // ── Replay: timestamp freshness (5-min window) ─────────────────────────
    if (!payload.timestamp || Date.now() - payload.timestamp > 300_000)
      return res(401, "Stale request");

    // ── Replay: nonce uniqueness (10-min TTL record) ───────────────────────
    if (!payload.nonce) return res(400, "Missing nonce");
    const noncePK = `NONCE#${teamId}#${payload.nonce}`;
    const nonce   = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: noncePK, SK: "NONCE" } }));
    if (nonce.Item) return res(409, "Duplicate request");
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: { PK: noncePK, SK: "NONCE", expires_at: Math.floor(Date.now() / 1000) + 600 },
    }));

    // ── TCPA hard gate ─────────────────────────────────────────────────────
    if (payload.opted_in !== true) {
      log("WARN", "TCPA_OPTIN_MISSING", { teamId });
      return res(202, "accepted_no_contact");
    }

    // ── Subscription check (fail closed if missing) ────────────────────────
    const team = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
    if (!team.Item) return res(401);
    if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation"); // Law 8
    if (team.Item.subscription_status !== "active") return res(402, "Subscription inactive");

    // ── Lead dedup by phone+email hash (48-hr TTL) ─────────────────────────
    const dedupHash = crypto.createHash("sha256")
      .update(`${teamId}:${payload.phone}:${payload.email ?? ""}`).digest("hex");
    const dedupPK   = `DEDUP#${teamId}#${dedupHash}`;
    const dedup     = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: dedupPK, SK: "DEDUP" } }));
    if (dedup.Item) { log("INFO", "LEAD_DEDUP_SKIP", { teamId }); return res(200, "deduplicated"); }
    await ddb.send(new PutCommand({
      TableName: process.env.TABLE_NAME,
      Item: { PK: dedupPK, SK: "DEDUP", expires_at: Math.floor(Date.now() / 1000) + 172_800 },
    }));

    // ── Enqueue — team_id from path injected, body value ignored ──────────
    const normalized = {
      team_id:          teamId,          // Law 1: always from path
      phone:            payload.phone,
      name:             payload.name    ?? null,
      email:            payload.email   ?? null,
      source:           payload.source  ?? "unknown",
      property_address: payload.property_address ?? null,
      price:            payload.price   ?? null,
      opted_in:         true,
      received_at:      new Date().toISOString(),
    };

    await sqs.send(new SendMessageCommand({
      QueueUrl:    process.env.LEAD_QUEUE_URL,
      MessageBody: JSON.stringify(normalized),
    }));

    log("INFO", "LEAD_QUEUED", { teamId });
    return res(200, "ok");

  } catch (err) {
    // Law 5: Fail closed — 500 with no detail leakage.
    log("ERROR", "INGEST_ERROR", { error: err.message });
    return res(500);
  }
};

// Twilio inbound SMS entry point (same file — /v1/webhook/twilio route).
export const twilioHandler = async (event) => {
  // TODO: validate X-Twilio-Signature before processing.
  // const valid = twilio.validateRequest(authToken, sig, url, body);
  // if (!valid) return res(403);
  // Then resolve team from From number via twilio-number-index GSI and enqueue.
  return res(200, "ok");
};

function res(code, body = "") {
  return { statusCode: code, headers: { "content-type": "text/plain" }, body: String(body) };
}
