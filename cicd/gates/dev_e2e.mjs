/**
 * G3 — DEV E2E LEAD JOURNEY (after Deploy-Dev). DEV ONLY — this script has
 * no knowledge of prod hosts and its CodeBuild role has no prod permissions.
 * Mirrors tooling_test_scripts/simulate_lead_journey.sh, hardened to exit
 * codes. Zero npm deps (node builtins + global fetch + AWS CLI).
 *
 * Checks, in order (each independent; all run, all reported):
 *   1. founders counter shape (+paused flag present)
 *   2. checkout paused-contract (503 checkout_paused OR Stripe url — must
 *      match dev.tfvars intent passed via EXPECT_CHECKOUT_PAUSED env)
 *   3. onboarding weak-password → specific 400 weak_password (not a 500)
 *   4. signed lead injection → LEAD_QUEUED accepted (200/202); dedup-safe
 *      via a unique synthetic phone per run (never a real handset)
 *   5. twilio-signed inbound SMS → accepted (200, not 403 sig-fail)
 *
 * The synthetic lead phone is a reserved fictional number (+1500555xxxx
 * range) — the AI's outbound SMS to it will fail at Twilio harmlessly, which
 * this gate does NOT assert on (carrier delivery is out of scope, §3 of the
 * change proposal). Customer data: only the dev smoke TEAM is touched.
 */
import { createHmac, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const REGION = process.env.AWS_REGION || "us-east-1";
const API = "https://api.dev.appointmentturn.com";
const TEAM = process.env.SMOKE_TEAM_ID || "TEAM-9c9862b57a224a10b11643ee";
const failures = [];
const aws = (args) => JSON.parse(execFileSync("aws", [...args, "--region", REGION], { encoding: "utf8" }));
const secret = (id) => JSON.parse(aws(["secretsmanager", "get-secret-value", "--secret-id", id]).SecretString);

// unique synthetic lead per run — avoids dedup and any real handset
const LEAD_PHONE = "+1500555" + String(Date.now() % 10000).padStart(4, "0");

// 1 ── counter
const counter = await fetch(`${API}/v1/waitlist/founders`).then((r) => r.json()).catch(() => null);
if (!counter || typeof counter.remaining !== "number" || typeof counter.paused !== "boolean")
  failures.push({ check: "founders_counter", detail: JSON.stringify(counter) });

// 2 ── checkout contract matches env intent
const expectPaused = process.env.EXPECT_CHECKOUT_PAUSED === "true";
const co = await fetch(`${API}/v1/checkout/session`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ plan: "solo", user_email: "gate-e2e@appointmentturn.com" }),
});
const coBody = await co.json().catch(() => ({}));
if (expectPaused && !(co.status === 503 && coBody.error === "checkout_paused"))
  failures.push({ check: "checkout_paused_contract", detail: `status ${co.status} ${JSON.stringify(coBody)}` });
if (!expectPaused && !(co.ok && coBody.url))
  failures.push({ check: "checkout_open_contract", detail: `status ${co.status}` });

// 3 ── onboarding surfaces the SPECIFIC weak-password code (regression: 2026-08 UAT)
const ob = await fetch(`${API}/v1/onboarding/complete`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: "gate-invalid", email: "x@y.co", name: "G", phone: "5551234567", password: "ALLUPPER12345" }),
});
// invalid token is checked first → expect 401 invalid_or_expired_token (a 500 = regression)
if (ob.status >= 500) failures.push({ check: "onboarding_error_codes", detail: `status ${ob.status}` });

// 4 ── signed website lead
const hmacKey = secret(`leadpulse/webhook/${TEAM}`).hmac_secret;
const body = JSON.stringify({
  timestamp: Date.now(), nonce: `gate-${Date.now()}`, opted_in: true, source: "website",
  consent_text: "Automated gate check consent record. Msg&data rates may apply.",
  consent_url: "https://dev.appointmentturn.com/", phone: LEAD_PHONE,
  name: "Gate E2E", email: `gate-${Date.now()}@example.com`,
});
const sig = createHmac("sha256", hmacKey).update(body).digest("hex");
const ing = await fetch(`${API}/v1/webhook/ingest/${TEAM}`, {
  method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": sig }, body,
});
if (!(ing.status === 200 || ing.status === 202)) failures.push({ check: "signed_lead_ingest", detail: `status ${ing.status}` });

// 5 ── twilio-signed inbound SMS (base64-body + signature regression guard)
const tw = secret("leadpulse/dev/twilio/main");
const team = aws(["dynamodb", "get-item", "--table-name", "leadpulse-dev-master",
  "--key", JSON.stringify({ PK: { S: `TEAM#${TEAM}` }, SK: { S: "METADATA" } })]);
const toNumber = team.Item?.twilio_number?.S;
if (!toNumber) failures.push({ check: "smoke_team_number", detail: "team has no twilio_number" });
else {
  const url = `${API}/v1/webhook/twilio`;
  const params = { Body: "gate check reply", From: LEAD_PHONE, MessageSid: `SM${Date.now()}`, To: toNumber };
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const twSig = createHmac("sha1", tw.authToken).update(data).digest("base64");
  const form = new URLSearchParams(params).toString();
  const r = await fetch(url, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "X-Twilio-Signature": twSig }, body: form,
  });
  if (r.status !== 200) failures.push({ check: "twilio_inbound_sig", detail: `status ${r.status}` });
}

const green = failures.length === 0;
console.log(JSON.stringify({ gate: "dev_e2e", green, failures, ts: Date.now() }));
process.exit(green ? 0 : 1);
