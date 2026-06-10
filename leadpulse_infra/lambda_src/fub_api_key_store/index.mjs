/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB API KEY STORE (FALLBACK)  —  lambda_src/fub_api_key_store/index.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 *  Dashboard endpoint: POST /v1/integrations/fub/api-key
 *  Protected by the JWT Lambda authorizer (route uses authorization_type CUSTOM).
 *  team_id comes from the authorizer-injected claim — NEVER from the request body.
 *
 *  Converted from TypeScript to plain .mjs because the Terraform build zips the
 *  source dir as-is with handler="index.handler" and does NOT transpile TS.
 *
 *  Before storing, the key is validated against FUB's /identity endpoint using
 *  the registered System headers, so an invalid key is rejected immediately.
 *  Storing this also clears any prior OAuth credentials (one active method).
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME     = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";

const cors = {
  "Access-Control-Allow-Origin": "https://app.appointmentturn.com",
  "Access-Control-Allow-Headers": "content-type,authorization",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Content-Type": "application/json",
};

// Extract team_id from the authorizer context. Supports both the simple-response
// authorizer (context.*) and JWT claim shapes — adjust to match your authorizer's
// output if it differs.
function getTeamId(event) {
  const a = event.requestContext?.authorizer || {};
  return a.team_id
      || a.lambda?.team_id
      || a.claims?.["custom:team_id"]
      || a.jwt?.claims?.["custom:team_id"]
      || null;
}

export const handler = async (event) => {
  if (event.requestContext?.http?.method === "OPTIONS") {
    return { statusCode: 200, headers: cors, body: "" };
  }

  try {
    const teamId = getTeamId(event);
    if (!teamId) {
      return { statusCode: 401, headers: cors, body: JSON.stringify({ error: "Unauthorized" }) };
    }

    const { api_key } = JSON.parse(event.body || "{}");
    if (!api_key || !api_key.startsWith("fka_")) {
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "Invalid API key. Must start with fka_" }) };
    }

    // Validate the key against FUB before storing it.
    const { system_name, system_key } = JSON.parse(
      (await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }))).SecretString || "{}"
    );
    if (!system_name || !system_key) {
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: "System headers not configured" }) };
    }

    const basic = Buffer.from(`${api_key}:`).toString("base64");
    const check = await fetch("https://api.followupboss.com/v1/identity", {
      method: "GET",
      headers: {
        "Authorization": `Basic ${basic}`,
        "X-System": system_name,
        "X-System-Key": system_key,
      },
    });

    if (!check.ok) {
      console.warn(`[FUB API Key Store] Validation failed for team ${teamId} (${check.status})`);
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "Follow Up Boss rejected this API key" }) };
    }

    // Store key; clear any OAuth creds so exactly one method is active.
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TEAM#${teamId}` }, SK: { S: "METADATA" } },
      UpdateExpression: "SET fub_api_key = :k, fub_auth_method = :m, fub_connected_at = :n, updated_at = :t REMOVE fub_oauth_credentials",
      ExpressionAttributeValues: {
        ":k": { S: api_key },
        ":m": { S: "api_key" },
        ":n": { N: String(Math.floor(Date.now() / 1000)) },
        ":t": { N: String(Date.now()) },
      },
    }));

    console.log(`[FUB API Key Store] Stored validated key for team ${teamId}`);
    return { statusCode: 200, headers: cors, body: JSON.stringify({ message: "Follow Up Boss connected", connected: true, method: "api_key" }) };

  } catch (err) {
    console.error("[FUB API Key Store] Error:", err.message);
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: "Failed to save API key" }) };
  }
};
