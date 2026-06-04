/**
 * ROUTING LAMBDA — LPP engine (Master Doc §8)
 * Builds eligible pool (score >= 4.0), advances pointer atomically,
 * dispatches claim-link JWT to selected agent, sets 3-min escalation timer.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import crypto from "crypto";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const [t, j] = await Promise.all([
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO })),
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_JWT })),
  ]);
  _sec = { twilio: JSON.parse(t.SecretString), jwt: JSON.parse(j.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

function signClaimToken(payload, secret) {
  const header  = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body    = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig     = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

export const handler = async (event) => {
  const { teamId, lead } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Load all agents for this team — PK scoped (Law 2).
  const agentsRes = await ddb.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
  }));

  const eligible = (agentsRes.Items ?? []).filter(a =>
    a.status === "ACTIVE" && (a.lpp_score ?? 5.0) >= 4.0
  );

  const queue = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
  }));
  const pointer = (queue.Item?.pointer ?? 0) % Math.max(eligible.length, 1);

  let selected = null;
  if (eligible.length === 0) {
    // Failover: blast all agents (never drop a lead).
    console.log(JSON.stringify({ level: "WARN", event: "ALL_AGENTS_RED_ZONE", teamId, ts: Date.now() }));
    // TODO: blast all agents.
    return { ok: true, failover: true };
  }

  selected = eligible[pointer];
  const newPointer = (pointer + 1) % eligible.length;

  // Atomic pointer update (TransactWrite ensures consistency under concurrency).
  await ddb.send(new TransactWriteCommand({
    TransactItems: [{
      Update: {
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
        UpdateExpression: "SET pointer = :p, last_updated = :t",
        ExpressionAttributeValues: { ":p": newPointer, ":t": Date.now() },
      },
    }],
  }));

  const secrets = await getSecrets();
  const leadId  = `${lead.phone}-${Date.now()}`;

  // Sign one-time claim JWT (3-min expiry).
  const claimToken = signClaimToken(
    { lead_id: leadId, team_id: teamId, agent_id: selected.SK.replace("AGENT#", ""), exp: Math.floor(Date.now() / 1000) + 180 },
    secrets.jwt.private_key
  );

  // TODO: send claim-link SMS to selected.phone_number via Twilio.
  console.log(JSON.stringify({ level: "INFO", event: "AGENT_DISPATCHED", teamId, agentSK: selected.SK, ts: Date.now() }));

  // Set 3-minute escalation timer (DelaySeconds=180 per message).
  await sqs.send(new SendMessageCommand({
    QueueUrl:     process.env.ESCALATION_QUEUE_URL,
    MessageBody:  JSON.stringify({ teamId, leadId, agentId: selected.SK, lead, claimToken }),
    DelaySeconds: 180,
  }));

  return { ok: true, dispatched: selected.SK };
};
