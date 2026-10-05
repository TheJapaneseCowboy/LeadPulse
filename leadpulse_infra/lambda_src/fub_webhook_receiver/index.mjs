/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB WEBHOOK RECEIVER  —  lambda_src/fub_webhook_receiver/index.mjs   (KAN-13)
 * ─────────────────────────────────────────────────────────────────────────────
 *  Public route:  POST /v1/webhook/fub/{teamId}
 *  (No authorizer — Follow Up Boss POSTs here; trust is the FUB-Signature HMAC.)
 *
 *  Thin by design: FUB requires a 2XX within 10s and retries for up to 8h
 *  otherwise. So this handler does the minimum and defers all real work:
 *    1) Verify the FUB-Signature (HMAC-SHA256 with the system-wide X-System-Key).
 *    2) Parse the notification (eventId / event / resourceIds / uri).
 *    3) Enqueue {teamId, ...event} to the fub-events SQS queue.
 *    4) Return 200 immediately. The fub_lead_worker does re-fetch/gate/dedup/map.
 *
 *  teamId comes from the URL path (the webhook is registered per-tenant at
 *  connect time), never from the body — mirrors Law 1 in the ingest Lambda.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { verifyFubSignature, parseWebhookEvent } from "./signature.mjs";

const sqs = new SQSClient({});
const sm = new SecretsManagerClient({});

const QUEUE_URL = process.env.FUB_EVENTS_QUEUE_URL;
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
// peopleUpdated / textMessagesCreated feed the takeover pause + assignment
// mirror in fub_lead_worker (takeover.mjs). Override via FUB_WEBHOOK_EVENTS.
const ALLOWED_EVENTS = (process.env.FUB_WEBHOOK_EVENTS || "peopleCreated,peopleUpdated,textMessagesCreated")
  .split(",").map((s) => s.trim()).filter(Boolean);

// 5-minute cache of the system key (same for all tenants).
let _key = null, _exp = 0;
async function getSystemKey() {
  if (_key && Date.now() < _exp) return _key;
  const sec = JSON.parse(
    (await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }))).SecretString || "{}"
  );
  _key = sec.x_system_key || sec.system_key || null;
  _exp = Date.now() + 300_000;
  return _key;
}

function resp(statusCode, body) {
  return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
}

export const handler = async (event) => {
  const teamId = event?.pathParameters?.teamId;
  const rawBody = event?.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event?.body || "");
  const h = event?.headers || {};
  const sig = h["fub-signature"] ?? h["FUB-Signature"] ?? h["Fub-Signature"];

  try {
    if (!teamId) return resp(400, { error: "missing_team" });

    const systemKey = await getSystemKey();
    if (!systemKey) {
      console.error(JSON.stringify({ level: "ERROR", event: "FUB_WH_NO_SYSTEM_KEY" }));
      return resp(500, { error: "server_config" });
    }
    if (!verifyFubSignature(rawBody, sig, systemKey)) {
      console.warn(JSON.stringify({ level: "WARN", event: "FUB_WH_BAD_SIGNATURE", teamId }));
      return resp(401, { error: "bad_signature" });
    }

    const evt = parseWebhookEvent(rawBody);
    // Ack malformed / uninteresting events with 200 so FUB stops retrying them.
    if (!evt || !evt.event) return resp(200, { ignored: "malformed" });
    if (!ALLOWED_EVENTS.includes(evt.event)) return resp(200, { ignored: evt.event });

    await sqs.send(new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify({ teamId, ...evt, receivedAt: Date.now() }),
    }));

    console.log(JSON.stringify({
      level: "INFO", event: "FUB_WH_ENQUEUED", teamId, fubEvent: evt.event, n: evt.resourceIds.length,
    }));
    return resp(200, { ok: true });
  } catch (err) {
    // 5xx on internal failure (e.g. SQS send) so FUB retries — at-least-once is
    // safe because the worker dedups on the FUB person id.
    console.error(JSON.stringify({ level: "ERROR", event: "FUB_WH_ERROR", teamId, message: err?.message }));
    return resp(500, { error: "server_error" });
  }
};
