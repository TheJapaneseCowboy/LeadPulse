#!/usr/bin/env node
/**
 * KAN-69 one-time backfill: copy every LIVE LEAD / CONV / OPTOUT item from the
 * main DynamoDB table into the S3 lead archive, using the SAME key scheme as
 * the stream archiver (lambda_src/archiver/transform.mjs → classify()).
 *
 * MUST run AFTER the archiver pipeline is deployed and BEFORE the 180-day TTL
 * change goes live (see leadpulse_infra/ARCHIVE_BACKFILL_RUNBOOK.md).
 * Idempotent: deterministic keys — re-runs simply overwrite identical objects.
 *
 * Usage (AWS creds in env, run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/backfill_archive.mjs \
 *     --table leadpulse-dev-master --bucket leadpulse-dev-lead-archive [--dry-run]
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { classify } from "../leadpulse_infra/lambda_src/archiver/transform.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const TABLE  = arg("table");
const BUCKET = arg("bucket");
const DRY    = process.argv.includes("--dry-run");
if (!TABLE || !BUCKET) {
  console.error("usage: backfill_archive.mjs --table <name> --bucket <name> [--dry-run]");
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3  = new S3Client({});
const nowIso = new Date().toISOString();

let scanned = 0, written = 0, skipped = 0;
let ExclusiveStartKey;
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey }));
  for (const item of page.Items ?? []) {
    scanned++;
    const cls = classify(item.PK, item.SK);
    if (!cls) { skipped++; continue; }
    const { expires_at, ...rest } = item;
    const key = `archive/${cls.teamId}/${cls.suffix}`;
    if (!DRY) {
      await s3.send(new PutObjectCommand({
        Bucket: BUCKET, Key: key, ContentType: "application/json",
        Body: JSON.stringify({
          entity: cls.entity, team_id: cls.teamId,
          archived_at: nowIso, archive_reason: "backfill", item: rest,
        }),
      }));
    }
    written++;
    if (written % 500 === 0) console.log(`...${written} written`);
  }
  ExclusiveStartKey = page.LastEvaluatedKey;
} while (ExclusiveStartKey);

console.log(JSON.stringify({ table: TABLE, bucket: BUCKET, dry_run: DRY, scanned, written, skipped }));
