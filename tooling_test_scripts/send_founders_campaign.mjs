#!/usr/bin/env node
/**
 * KAN-78 ops: send the founders campaign through Resend (SES prod denied).
 *
 * Pipeline per recipient, in order:
 *   1. read the CSV minted by mint_founder_links.mjs (email,name,link)
 *   2. skip anyone with a SYS#SUPPRESS#<email> record (bounce/complaint table)
 *   3. send a personal email with THEIR unique founders link (non-transferable
 *      by design: the token is email-bound and verified server-side)
 *   4. throttle to stay far under Resend rate limits (free tier: 100/day —
 *      count your day's transactional sends before firing ~100 of these)
 *
 * CAN-SPAM: unsubscribe instruction + business identity in the footer; any
 * reply/unsubscribe request gets a manual SYS#SUPPRESS record before the next
 * send. DRY RUN by default — nothing sends without --live.
 *
 * Usage (run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/send_founders_campaign.mjs \
 *     --csv links.csv --table leadpulse-prod-master \
 *     --resend-secret leadpulse/resend/main [--live] [--limit 95]
 */
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { buildMailPayload, sendMail } from "../leadpulse_infra/lambda_src/ai/mailer.mjs";
import { suppressionKey } from "../leadpulse_infra/lambda_src/ai/suppression.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const CSV = arg("csv"), TABLE = arg("table"), RESEND_SECRET = arg("resend-secret", "leadpulse/resend/main");
const LIVE = process.argv.includes("--live");
const LIMIT = Number(arg("limit", "95")); // free tier is 100/day; leave headroom
if (!CSV || !TABLE) {
  console.error("usage: send_founders_campaign.mjs --csv links.csv --table <main table> [--resend-secret id] [--live] [--limit 95]");
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});
const apiKey = LIVE
  ? JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: RESEND_SECRET }))).SecretString ?? "{}").api_key
  : null;

const subject = "Your AppointmentTurn founders invite — 50% off for life";
const body = (first, link) => `Hi${first ? " " + first : ""},

You joined the AppointmentTurn waitlist — thank you. We launch this week, and as one of our first 100 founding members you get 50% off the Solo plan for life: $74.50/mo instead of $149, for as long as you keep your subscription.

This link is personal to you and can't be transferred (it's tied to this email address):

${link}

It's first come, first served across the whole waitlist — once 100 founding spots are registered, the discount is gone for good.

What you get: your own business number that answers every new lead by text in under 60 seconds, qualifies them in a real conversation, and books showings straight onto your Google Calendar — synced to Follow Up Boss.

Questions? Just reply to this email.

— Karoly, AppointmentTurn
appointmentturn.com

--
You're receiving this because you joined the waitlist at appointmentturn.com.
To unsubscribe, reply with "unsubscribe" and we'll remove you immediately.
AppointmentTurn · https://appointmentturn.com/subpages/legal.html`;

// CSV parse: header line then email,"name",link (name may contain commas).
const rows = readFileSync(CSV, "utf8").trim().split("\n").slice(1).map((l) => {
  const m = l.match(/^([^,]+),"(.*)",(.+)$/);
  return m ? { email: m[1], name: m[2], link: m[3] } : null;
}).filter(Boolean);

let sent = 0, suppressed = 0, failed = 0;
for (const { email, name, link } of rows) {
  if (sent >= LIMIT) { console.error(`limit ${LIMIT} reached — send the remainder tomorrow (free-tier daily cap)`); break; }
  const sup = await ddb.send(new GetCommand({ TableName: TABLE, Key: suppressionKey(email) }));
  if (sup.Item) { console.error(`SUPPRESSED skip ${email} (${sup.Item.reason})`); suppressed++; continue; }

  const first = name.split(" ")[0];
  if (!LIVE) { console.log(`DRY ${email} -> ${link.slice(0, 60)}…`); sent++; continue; }

  const res = await sendMail(buildMailPayload({ to: email, subject, text: body(first, link) }), apiKey);
  if (res.ok) { console.log(`SENT ${email} (${res.id})`); sent++; }
  else { console.error(`FAILED ${email}: ${res.error}`); failed++; }
  await sleep(600); // ~1.6 req/s, well under Resend rate limits
}
console.error(`done: ${sent} ${LIVE ? "sent" : "dry"}, ${suppressed} suppressed, ${failed} failed`);
