/**
 * ses_events — SES bounce/complaint suppression writer (KAN-74).
 *
 * Trigger: SNS topic wired as a config-set event destination (bounce, complaint).
 * Action:  write a permanent SYS#SUPPRESS#<email> record per hard-bounced or
 *          complaining recipient. Senders (ai notifyAgentBooking, future
 *          campaign tooling) check this record before every SendEmail.
 *
 * Idempotent: PutCommand overwrite of an identical key is a no-op in effect,
 * so SNS at-least-once delivery is safe.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { parseSnsRecords, extractSuppressions, suppressionItem } from "./suppression.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const handler = async (event) => {
  for (const msg of parseSnsRecords(event)) {
    for (const { email, reason } of extractSuppressions(msg)) {
      await ddb.send(new PutCommand({
        TableName: process.env.TABLE_NAME,
        Item: suppressionItem(email, reason),
      }));
      console.log(JSON.stringify({ level: "INFO", event: "EMAIL_SUPPRESSED", reason, email, ts: Date.now() }));
    }
  }
  return { ok: true };
};
