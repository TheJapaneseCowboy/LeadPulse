/**
 * Request signing for the simulator's injected provider events — pure
 * (node:crypto only). Both match what the receivers verify:
 *   - Twilio inbound: X-Twilio-Signature = base64(HMAC-SHA1(authToken,
 *     url + concat(sorted key+value))) over a form-encoded body
 *     (ingest/index.mjs twilioHandler → twilio.validateRequest).
 *   - FUB webhook: FUB-Signature = base64(HMAC-SHA256(x_system_key, rawBody))
 *     (fub_webhook_receiver/signature.mjs verifyFubSignature).
 */
import crypto from "node:crypto";

export function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return crypto.createHmac("sha1", String(authToken)).update(data, "utf8").digest("base64");
}

/** Everything needed to POST one inbound SMS as Twilio would. */
export function twilioInboundRequest({ apiBaseUrl, authToken, from, to, body, messageSid = null, nowMs = Date.now() } = {}) {
  const url = `${apiBaseUrl}/v1/webhook/twilio`;
  const params = {
    Body: body,
    From: from,
    MessageSid: messageSid ?? `SIM${nowMs}${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`,
    NumMedia: "0",
    To: to,
  };
  return {
    url,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "X-Twilio-Signature": twilioSignature(authToken, url, params) },
    body: new URLSearchParams(params).toString(),
  };
}

export function fubSignature(rawBody, systemKey) {
  return crypto.createHmac("sha256", String(systemKey)).update(rawBody ?? "", "utf8").digest("base64");
}

/** Everything needed to POST one FUB webhook notification to the public receiver. */
export function fubWebhookRequest({ apiBaseUrl, systemKey, teamId, event, resourceIds, nowMs = Date.now() } = {}) {
  const url = `${apiBaseUrl}/v1/webhook/fub/${encodeURIComponent(teamId)}`;
  const body = JSON.stringify({
    eventId: `sim-${event}-${nowMs}-${resourceIds.join("-")}`,
    event,
    resourceIds: resourceIds.map(String),
    uri: `https://api.followupboss.com/v1/${event.startsWith("people") ? "people" : "textMessages"}?id=${resourceIds.join(",")}`,
    simulated: true,
  });
  return {
    url,
    method: "POST",
    headers: { "content-type": "application/json", "FUB-Signature": fubSignature(body, systemKey) },
    body,
  };
}
