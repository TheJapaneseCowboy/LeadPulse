/**
 * CRM SYNC LAMBDA — async invoke from AI Lambda
 * Adapters: Follow Up Boss, Sierra Interactive, kvCORE.
 * Only reads team config; only writes sync log (lp-crm-role scoping).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const [fub, sierra] = await Promise.all([
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_FUB })),
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_SIERRA })),
  ]);
  _sec = { fub: JSON.parse(fub.SecretString), sierra: JSON.parse(sierra.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

const adapters = {
  follow_up_boss: async (secrets, payload) => {
    // POST to Follow Up Boss REST API.
    console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_FUB", teamId: payload.teamId, ts: Date.now() }));
    // TODO: await fetch("https://api.followupboss.com/v1/events", { ... })
  },
  sierra: async (secrets, payload) => {
    console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_SIERRA", teamId: payload.teamId, ts: Date.now() }));
    // TODO: Sierra webhook push.
  },
  kvcore: async (_secrets, payload) => {
    console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_KVCORE", teamId: payload.teamId, ts: Date.now() }));
  },
};

export const handler = async (event) => {
  const { teamId, lead, qualification } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Read team config (GetItem only — lp-crm-role restriction).
  const team = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
  if (!team.Item) throw new Error("Team not found");
  if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");

  const secrets = await getSecrets();
  const adapter = adapters[team.Item.crm_type] ?? adapters.follow_up_boss;
  await adapter(secrets, { teamId, lead, qualification });

  // Write sync log (PutItem only).
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: { PK: `TEAM#${teamId}#CRMSYNC`, SK: `${lead?.phone}#${Date.now()}`, status: "synced", ts: Date.now() },
  }));
};
