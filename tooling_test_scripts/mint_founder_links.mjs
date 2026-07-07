#!/usr/bin/env node
/**
 * KAN-70 ops: mint a personal founders link for EVERY waitlist contact.
 * Outputs CSV (email,name,link) on stdout — feed it to your email send
 * (manual for the first campaign, per the ticket).
 *
 * The link carries a signed HS256 token bound to the recipient's email; the
 * checkout Lambda verifies it and locks the Stripe session to that email, so
 * forwarding the link to someone else is useless.
 *
 * Usage (AWS creds in env; run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/mint_founder_links.mjs \
 *     --waitlist-table leadpulse-dev-waitlist --secret leadpulse/jwt/signing \
 *     --base-url https://dev.appointmentturn.com [--days 30] > links.csv
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { signFounderToken, normalizeEmail } from "../leadpulse_infra/lambda_src/checkout/founders.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const TABLE = arg("waitlist-table"), SECRET = arg("secret"), BASE = arg("base-url");
const days = Number(arg("days", "30"));
if (!TABLE || !SECRET || !BASE) {
  console.error("usage: mint_founder_links.mjs --waitlist-table <t> --secret <jwt secret id> --base-url <url> [--days 30]");
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});
const key = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: SECRET }))).SecretString).private_key;
const exp = Math.floor(Date.now() / 1000) + days * 86_400;

console.log("email,name,link");
let ExclusiveStartKey, count = 0;
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey }));
  for (const item of page.Items ?? []) {
    const email = normalizeEmail(item.email);
    if (!email) continue;
    const token = signFounderToken({ e: email, exp }, key);
    const name = String(item.name ?? "").replaceAll('"', "'");
    console.log(`${email},"${name}",${BASE}/pricing?ft=${encodeURIComponent(token)}`);
    count++;
  }
  ExclusiveStartKey = page.LastEvaluatedKey;
} while (ExclusiveStartKey);
console.error(`${count} links minted (exp ${days}d)`);
