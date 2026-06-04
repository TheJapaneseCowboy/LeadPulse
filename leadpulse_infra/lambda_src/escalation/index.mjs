/**
 * ESCALATION LAMBDA — LPP timeout + failover (Master Doc §8, §13 Failure Path)
 * Triggered by SQS escalation queue after 3-minute delay.
 * Checks claim status: timeout → -1 LPP + failover blast; ghost snatch → -3 LPP.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import crypto from "crypto";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecret(arn) {
  if (Date.now() < _exp) return _sec;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: arn }));
  _sec = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _sec;
}

function verifyToken(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const sig = crypto.createHmac("sha256", secret)
    .update(`${parts[0]}.${parts[1]}`).digest("base64url");
  if (sig !== parts[2]) return null;
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  if (payload.exp < Date.now() / 1000) return null; // expired
  return payload;
}

async function writeLPPEvent(teamId, agentId, delta, reason, leadId) {
  const now = Date.now();
  // Write LPP event log — PK server-side.
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK: `TEAM#${teamId}#LPP`, SK: `${agentId}#${now}`,
      event_type: reason, delta, lead_id: leadId, ts: now,
      expires_at: Math.floor(now / 1000) + 63_072_000, // 2 years
    },
  }));
  // Update agent score atomically (ADD prevents race conditions).
  await ddb.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
    UpdateExpression: "ADD lpp_score :d SET last_lpp_event = :t",
    ExpressionAttributeValues: { ":d": delta, ":t": now },
  }));
}

export const handler = async (event) => {
  const failures = [];

  for (const record of event.Records ?? []) {
    try {
      const msg     = JSON.parse(record.body);
      const { teamId, leadId, agentId, lead, claimToken } = msg;
      if (!teamId) throw new Error("No teamId");

      const jwtSec  = await getSecret(process.env.SECRET_JWT);
      const payload = verifyToken(claimToken, jwtSec.private_key);

      // Check lead claim status — PK server-side (Laws 1+2).
      const leadPK  = `TEAM#${teamId}#LEAD`;
      const leadSK  = leadId;
      const leadRec = await ddb.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: leadPK, SK: leadSK },
      }));

      // Law 8: post-read ownership check.
      if (leadRec.Item && !leadRec.Item.PK.startsWith(`TEAM#${teamId}`))
        throw new Error("TenantViolation");

      const status = leadRec.Item?.routing_status ?? "PENDING";

      if (status === "PENDING") {
        // Timeout — penalise and failover.
        console.log(JSON.stringify({ level: "INFO", event: "LEAD_TIMEOUT", teamId, leadId, agentId, ts: Date.now() }));
        await writeLPPEvent(teamId, agentId, -1, "TIMEOUT", leadId);
        // TODO: blast failover SMS to all eligible agents with steal-link.
      } else if (status === "CLAIMED") {
        // Ghost-snatch check: claimed but no outbound call logged within 5 min?
        const claimedAt    = leadRec.Item?.claimed_at ?? 0;
        const callLogged   = leadRec.Item?.call_logged_at ?? 0;
        const ghostWindow  = 5 * 60 * 1000;
        if (!callLogged || callLogged - claimedAt > ghostWindow) {
          console.log(JSON.stringify({ level: "WARN", event: "GHOST_SNATCH", teamId, leadId, agentId, ts: Date.now() }));
          await writeLPPEvent(teamId, agentId, -3, "GHOST_SNATCH", leadId);
        } else {
          await writeLPPEvent(teamId, agentId, +1, "CLAIM_SUCCESS", leadId);
        }
      }

    } catch (err) {
      console.log(JSON.stringify({ level: "ERROR", event: "ESCALATION_FAIL", error: err.message, ts: Date.now() }));
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
};
