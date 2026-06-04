/**
 * DASHBOARD LAMBDA — JWT-protected, tenant-isolated data API.
 * Assumes lp-tenant-data-role with session tag before ANY DynamoDB call.
 * Law 8: post-read PK ownership check on every returned record.
 * Security Spec §4: broker vs agent route enforcement.
 */
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const sts = new STSClient({});

// Extract validated claims injected by the Lambda authorizer into requestContext.
function getClaims(event) {
  const ctx = event.requestContext?.authorizer?.lambda ?? {};
  return {
    teamId: ctx.team_id,
    role:   ctx.role,
    sub:    ctx.sub,
  };
}

// Assume the tenant-scoped role, tagging the session with tenant_id.
// IAM LeadingKeys condition on that role enforces data isolation independently.
async function tenantClient(teamId) {
  const res = await sts.send(new AssumeRoleCommand({
    RoleArn:         process.env.TENANT_ROLE_ARN,
    RoleSessionName: `dash-${teamId}`.slice(0, 64),
    DurationSeconds: 900,
    Tags: [{ Key: "tenant_id", Value: teamId }],
    TransitiveTagKeys: ["tenant_id"],
  }));
  const c = res.Credentials;
  return DynamoDBDocumentClient.from(new DynamoDBClient({
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
  }));
}

// Post-read ownership check (Law 8) — every record, not just at route level.
function assertOwnership(items, teamId) {
  for (const item of items) {
    if (!item.PK.startsWith(`TEAM#${teamId}`))
      throw new Error(`TenantViolation: PK ${item.PK} != TEAM#${teamId}`);
  }
}

function json(status, body) {
  return { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export const handler = async (event) => {
  const { teamId, role, sub } = getClaims(event);
  if (!teamId) return json(403, { error: "no tenant context" });

  const route = event.requestContext?.routeKey ?? `${event.httpMethod} ${event.path}`;

  try {
    const doc = await tenantClient(teamId);

    // ── Broker + Agent: GET /v1/leads ───────────────────────────────────────
    if (route === "GET /v1/leads" || route === "GET /v1/leads/mine") {
      const isMine = route.includes("mine");
      const pk     = `TEAM#${teamId}#LEAD`;
      const res    = await doc.send(new QueryCommand({
        TableName: process.env.TABLE_NAME,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": pk },
        ...(isMine ? { FilterExpression: "assigned_agent = :sub", ExpressionAttributeValues: { ":pk": pk, ":sub": sub } } : {}),
        Limit: 100,
        ScanIndexForward: false,
      }));
      assertOwnership(res.Items ?? [], teamId);
      return json(200, { items: res.Items ?? [] });
    }

    // ── Agent: POST /v1/leads/claim ─────────────────────────────────────────
    if (route === "POST /v1/leads/claim") {
      if (role !== "agent") return json(403, { error: "agents only" });
      const { token } = JSON.parse(event.body ?? "{}");
      // TODO: verify JWT token (signed by routing Lambda), mark lead CLAIMED.
      return json(200, { claimed: true });
    }

    // ── Agent: GET /v1/dashboard/me ─────────────────────────────────────────
    if (route === "GET /v1/dashboard/me") {
      const res = await doc.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${sub}` },
      }));
      if (!res.Item) return json(404, { error: "agent not found" });
      assertOwnership([res.Item], teamId);
      return json(200, res.Item);
    }

    // ── Broker only: GET /v1/lpp/scores ────────────────────────────────────
    if (route === "GET /v1/lpp/scores") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const res = await doc.send(new QueryCommand({
        TableName: process.env.TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
      }));
      assertOwnership(res.Items ?? [], teamId);
      return json(200, { agents: res.Items ?? [] });
    }

    return json(404, { error: "not found" });

  } catch (err) {
    if (err.name === "AccessDeniedException") return json(403, { error: "forbidden" });
    if (err.message?.startsWith("TenantViolation")) {
      console.log(JSON.stringify({ level: "ERROR", event: "TENANT_VIOLATION_ERROR", teamId, error: err.message, ts: Date.now() }));
      return json(403, { error: "forbidden" });
    }
    console.log(JSON.stringify({ level: "ERROR", event: "DASHBOARD_ERROR", error: err.message, ts: Date.now() }));
    return json(500, { error: "internal error" });
  }
};
