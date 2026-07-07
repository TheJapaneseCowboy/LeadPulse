/**
 * ARCHIVER LAMBDA (KAN-69) — DynamoDB Streams → S3 lead archive.
 *
 * Consumes the main table's stream and persists LEAD / CONV / OPTOUT items to
 * the archive bucket. TTL expiry is what moves an item from the 180-day hot
 * window into the archive; INSERT/MODIFY events keep the archived copy current
 * so nothing is lost even if a TTL REMOVE event were ever missed.
 *
 * All mapping logic is pure and tested (transform.mjs / tests/archiver.test.mjs).
 * This file is I/O only: S3 PutObject + partial-batch failure reporting
 * (ReportBatchItemFailures) so one bad record never stalls the shard.
 */
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { toArchiveAction } from "./transform.mjs";

const s3 = new S3Client({});

export const handler = async (event) => {
  const batchItemFailures = [];

  for (const record of event.Records ?? []) {
    const act = toArchiveAction(record);
    if (act.action === "skip") continue;

    try {
      await s3.send(new PutObjectCommand({
        Bucket:      process.env.ARCHIVE_BUCKET,
        Key:         act.key,
        Body:        act.body,
        ContentType: "application/json",
      }));
    } catch (err) {
      console.error(JSON.stringify({
        level: "ERROR", event: "ARCHIVE_PUT_FAILED",
        key: act.key, error: err.message, ts: Date.now(),
      }));
      batchItemFailures.push({ itemIdentifier: record.dynamodb?.SequenceNumber });
    }
  }

  return { batchItemFailures };
};
