/**
 * BILLING CLEANUP LAMBDA — guaranteed Stripe subscription cancellation.
 *
 * Consumes durable cancellation intents from the billing-cleanup queue. The
 * dashboard's account-delete flow enqueues the intent BEFORE purging any data
 * and still attempts an immediate cancel; this consumer is the guarantee —
 * it retries via SQS redelivery until Stripe confirms the subscription is not
 * billing (idempotent: "already canceled"/"missing" count as success).
 * After max receives, the message lands in the alarmed DLQ for a human.
 *
 * Classification logic is pure + tested (stripe_cancel.mjs / tests/billing_cleanup.test.mjs).
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { classifyCancelResponse, parseIntent } from "./stripe_cancel.mjs";

const sm = new SecretsManagerClient({});
let _key = null, _exp = 0;
async function getStripeKey() {
  if (_key && Date.now() < _exp) return _key;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }));
  _key = JSON.parse(r.SecretString).secret_key;
  _exp = Date.now() + 300_000;
  return _key;
}

export const handler = async (event) => {
  const batchItemFailures = [];

  for (const record of event.Records ?? []) {
    const intent = parseIntent(record.body);
    if (!intent) {
      // Poison message — log and drop (do NOT retry forever).
      console.error(JSON.stringify({ level: "ERROR", event: "BILLING_CLEANUP_POISON", body: String(record.body).slice(0, 200), ts: Date.now() }));
      continue;
    }
    try {
      const resp = await fetch(
        `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(intent.subscription_id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${await getStripeKey()}` } },
      );
      const body = await resp.text().catch(() => "");
      const verdict = classifyCancelResponse(resp.status, body);
      console.log(JSON.stringify({
        level: verdict === "done" ? "INFO" : "WARN",
        event: verdict === "done" ? "BILLING_CLEANUP_CANCELED" : "BILLING_CLEANUP_RETRY",
        teamId: intent.team_id, subId: intent.subscription_id,
        status: resp.status, ts: Date.now(),
      }));
      if (verdict === "retry") batchItemFailures.push({ itemIdentifier: record.messageId });
    } catch (err) {
      console.error(JSON.stringify({ level: "ERROR", event: "BILLING_CLEANUP_ERROR", subId: intent.subscription_id, error: err.message, ts: Date.now() }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};
