/**
 * G4 — PROD SMOKE (after Apply-Prod). STRICTLY READ-ONLY on customer data:
 * public HTTPS endpoints, DLQ depths, alarm states. No DynamoDB access, no
 * secrets, no writes of any kind. The paired cold-start sweep runs separately.
 *
 * Usage: node prod_smoke.mjs   (region via AWS_REGION)
 * Exit 0 pass · 1 fail (alerts via pipeline failure -> existing alarms).
 */
import { execFileSync } from "node:child_process";

const REGION = process.env.AWS_REGION || "us-east-1";
const API = "https://api.appointmentturn.com";
const failures = [];
const aws = (args) => JSON.parse(execFileSync("aws", [...args, "--region", REGION], { encoding: "utf8" }));

// 1) Public endpoints behave.
const counter = await fetch(`${API}/v1/waitlist/founders`).then((r) => r.json()).catch(() => null);
if (!counter || typeof counter.remaining !== "number") failures.push({ check: "founders_counter", detail: JSON.stringify(counter) });

const checkout = await fetch(`${API}/v1/checkout/session`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: "solo" }),
}).catch(() => null);
// Contract: 503 while paused, 4xx/200 when open — 5xx (other than 503) = broken.
if (!checkout || (checkout.status >= 500 && checkout.status !== 503)) failures.push({ check: "checkout", detail: `status ${checkout?.status}` });

// 2) Every DLQ empty.
const dlqs = ["lead-dlq", "escalation-dlq", "billing-cleanup-dlq", "fub-events-dlq", "archiver-dlq"];
for (const q of dlqs) {
  try {
    const url = aws(["sqs", "get-queue-url", "--queue-name", `leadpulse-prod-${q}`]).QueueUrl;
    const n = Number(aws(["sqs", "get-queue-attributes", "--queue-url", url, "--attribute-names", "ApproximateNumberOfMessages"]).Attributes.ApproximateNumberOfMessages);
    if (n > 0) failures.push({ check: `dlq_${q}`, detail: `${n} messages` });
  } catch (e) { failures.push({ check: `dlq_${q}`, detail: String(e.message).slice(0, 120) }); }
}

// 3) No alarm firing.
try {
  const alarms = aws(["cloudwatch", "describe-alarms", "--state-value", "ALARM", "--alarm-name-prefix", "leadpulse-prod"]);
  for (const a of alarms.MetricAlarms ?? []) failures.push({ check: "alarm", detail: a.AlarmName });
} catch (e) { failures.push({ check: "alarms_read", detail: String(e.message).slice(0, 120) }); }

const green = failures.length === 0;
console.log(JSON.stringify({ gate: "prod_smoke", green, failures, ts: Date.now() }));
process.exit(green ? 0 : 1);
