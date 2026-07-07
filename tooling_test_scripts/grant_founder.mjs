#!/usr/bin/env node
/**
 * KAN-70 ops: manually grant founder status to a specific email — works even
 * when all 50 waitlist slots are consumed (grants bypass the counter).
 * Writes SYS#FOUNDER_GRANT#<email> to the main table and prints the personal
 * signed pricing link to send them.
 *
 * Usage (AWS creds in env; run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/grant_founder.mjs \
 *     --table leadpulse-dev-master --secret leadpulse/jwt/signing \
 *     --email agent@example.com --base-url https://dev.appointmentturn.com \
 *     [--days 30] [--reason "conference promise"]
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { signFounderToken, normalizeEmail, grantRecordKey } from "../leadpulse_infra/lambda_src/checkout/founders.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const TABLE = arg("table"), SECRET = arg("secret"), BASE = arg("base-url");
const email = normalizeEmail(arg("email"));
const days = Number(arg("days", "30"));
if (!TABLE || !SECRET || !BASE || !email) {
  console.error("usage: grant_founder.mjs --table <t> --secret <jwt secret id> --email <e> --base-url <marketing url> [--days 30] [--reason <r>]");
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

await ddb.send(new PutCommand({
  TableName: TABLE,
  Item: {
    ...grantRecordKey(email),
    email,
    granted_by: process.env.USER ?? "ops",
    reason: arg("reason", "manual grant"),
    created_at: new Date().toISOString(),
  },
}));

const key = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: SECRET }))).SecretString).private_key;
const token = signFounderToken({ e: email, exp: Math.floor(Date.now() / 1000) + days * 86_400 }, key);
console.log(`grant recorded for ${email}`);
console.log(`${BASE}/pricing?ft=${encodeURIComponent(token)}`);
