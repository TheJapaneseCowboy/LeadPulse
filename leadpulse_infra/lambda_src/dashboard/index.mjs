/**
 * DASHBOARD LAMBDA — JWT-protected, tenant-isolated data API.
 * Assumes lp-tenant-data-role with session tag before ANY DynamoDB call.
 * Law 8: post-read PK ownership check on every returned record.
 * Security Spec §4: broker vs agent route enforcement.
 *
 * ── FIXES ──────────────────────────────────────────────────────────────────
 * FIX 1: POST /v1/leads/claim always returned { claimed: true } without
 *         verifying the claim token or touching DynamoDB. This meant:
 *         (a) Any agent could claim any lead with a fake token.
 *         (b) The lead's routing_status was never updated to CLAIMED.
 *         (c) The escalation Lambda always found leads as PENDING and
 *             applied the -1 LPP penalty even after a real claim.
 *         Fixed: verify the HS256 JWT, check expiry, assert agent_id matches
 *         the caller's JWT sub, then write CLAIMED status to DynamoDB.
 *
 * FIX 2: Imported SecretsManagerClient, GetSecretValueCommand, and crypto
 *         for claim token verification. These were missing from the original.
 *
 * FIX 3: Imported UpdateCommand — needed to write CLAIMED status on the lead.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { STSClient, AssumeRoleCommand }       from "@aws-sdk/client-sts";
import { DynamoDBClient }                     from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, GetCommand, UpdateCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";  // FIX 3 — UpdateCommand added; BatchWriteCommand for account delete
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";           // FIX 2 — added
import { CognitoIdentityProviderClient, AdminDeleteUserCommand } from "@aws-sdk/client-cognito-identity-provider"; // account delete
import crypto                                 from "crypto";                                             // FIX 2 — added
import { teamPartitions, assertAllOwned, toDeleteBatches } from "./account_purge.mjs"; // account-delete (unit-tested, pure)
import { computeMetrics } from "./metrics.mjs"; // performance tiles (unit-tested, pure)

const sts     = new STSClient({});
const sm      = new SecretsManagerClient({});   // FIX 2
const cognito = new CognitoIdentityProviderClient({});

// 5-minute JWT secret cache
let _jwtSecret = null, _jwtExp = 0;
async function getJwtSecret() {
  if (Date.now() < _jwtExp) return _jwtSecret;
  const r    = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_JWT }));
  _jwtSecret = JSON.parse(r.SecretString).private_key;
  _jwtExp    = Date.now() + 300_000;
  return _jwtSecret;
}

// Broker pool id from SECRET_COGNITO (NOT an env var — referencing the pool in
// local.functions creates a Cognito↔Lambda dependency cycle). Same pattern as
// the stripe_webhook/authorizer lambdas. 5-min cache.
let _poolId = null, _poolExp = 0;
async function getBrokerPoolId() {
  if (Date.now() < _poolExp && _poolId) return _poolId;
  const cfg = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }))).SecretString);
  _poolId  = cfg.broker_pool_id || (cfg.broker_issuer ? cfg.broker_issuer.split("/").pop() : null);
  _poolExp = Date.now() + 300_000;
  return _poolId;
}

// FIX 1 — claim token verifier (same signing scheme as routing Lambda)
function verifyClaimToken(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const sig = crypto.createHmac("sha256", secret)
    .update(`${parts[0]}.${parts[1]}`).digest("base64url");
  if (sig !== parts[2]) return null;                              // signature mismatch

  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  if (payload.exp < Math.floor(Date.now() / 1000)) return null;  // expired

  return payload;
}

function getClaims(event) {
  const ctx = event.requestContext?.authorizer?.lambda ?? {};
  const email = event.requestContext?.authorizer?.lambda?.email ?? "";
  return { teamId: ctx.team_id, role: ctx.role, sub: ctx.sub, email };
}

async function tenantClient(teamId) {
  const res = await sts.send(new AssumeRoleCommand({
    RoleArn:          process.env.TENANT_ROLE_ARN,
    RoleSessionName:  `dash-${teamId}`.slice(0, 64),
    DurationSeconds:  900,
    Tags:             [{ Key: "tenant_id", Value: teamId }],
    TransitiveTagKeys: ["tenant_id"],
  }));
  const c = res.Credentials;
  return DynamoDBDocumentClient.from(new DynamoDBClient({
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
  }));
}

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
  const { teamId, role, sub, email } = getClaims(event);
  if (!teamId) return json(403, { error: "no tenant context" });

  const route = event.requestContext?.routeKey ?? `${event.httpMethod} ${event.path}`;

  try {
    const doc = await tenantClient(teamId);

    // ── Performance metrics — four read-only tiles (KAN-21) ──────────────────
    if (route === "GET /v1/metrics") {
      const q = (suffix) => doc.send(new QueryCommand({
        TableName: process.env.TABLE_NAME,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#${suffix}` },
      }));
      const [leadsRes, convRes, apptRes] = await Promise.all([q("LEAD"), q("CONV"), q("APPT")]);
      const leads = leadsRes.Items ?? [];
      const convTurns = convRes.Items ?? [];
      const appts = apptRes.Items ?? [];
      assertOwnership(leads, teamId);
      assertOwnership(convTurns, teamId);
      assertOwnership(appts, teamId);
      return json(200, computeMetrics({ leads, convTurns, appts }));
    }

    // ── Broker + Agent: GET /v1/leads ───────────────────────────────────────
    if (route === "GET /v1/leads" || route === "GET /v1/leads/mine") {
      const isMine = route.includes("mine");
      const pk     = `TEAM#${teamId}#LEAD`;
      const params = {
        TableName:                 process.env.TABLE_NAME,
        KeyConditionExpression:    "PK = :pk",
        ExpressionAttributeValues: { ":pk": pk },
        Limit:                     100,
        ScanIndexForward:          false,
      };
      if (isMine) {
        params.FilterExpression                     = "assigned_agent = :sub";
        params.ExpressionAttributeValues[":sub"]    = sub;
      }
      const res = await doc.send(new QueryCommand(params));
      assertOwnership(res.Items ?? [], teamId);
      return json(200, { items: res.Items ?? [] });
    }

    // ── Agent: POST /v1/leads/claim ─────────────────────────────────────────
    // FIX 1 — was: always return { claimed: true } with no verification or DB write
    if (route === "POST /v1/leads/claim") {
      if (role !== "agent") return json(403, { error: "agents only" });

      const { token } = JSON.parse(event.body ?? "{}");
      if (!token)    return json(400, { error: "missing token" });

      // FIX 1a — verify the JWT signed by the routing Lambda
      const jwtSecret = await getJwtSecret();
      const payload   = verifyClaimToken(token, jwtSecret);
      if (!payload)  return json(400, { error: "invalid or expired claim token" });

      // FIX 1b — assert the agent claiming is the one named in the token
      //           (prevents one agent from using another agent's claim link)
      if (payload.agent_id !== sub && payload.agent_id !== "FAILOVER") {
        return json(403, { error: "token not issued to this agent" });
      }

      // FIX 1c — assert tenant isolation (Law 1)
      if (payload.team_id !== teamId) {
        console.log(JSON.stringify({ level: "ERROR", event: "CLAIM_TENANT_VIOLATION", teamId, token_team: payload.team_id, ts: Date.now() }));
        return json(403, { error: "forbidden" });
      }

      // FIX 1d — write CLAIMED to the lead record atomically
      //           ConditionExpression prevents double-claims
      const leadSK = payload.lead_id;
      const now    = Date.now();
      try {
        await doc.send(new UpdateCommand({
          TableName:                 process.env.TABLE_NAME,
          Key: { PK: `TEAM#${teamId}#LEAD`, SK: leadSK },
          UpdateExpression:          "SET routing_status = :s, assigned_agent = :a, claimed_at = :t",
          ConditionExpression:       "routing_status = :pending",   // only claim once
          ExpressionAttributeValues: {
            ":s":       "CLAIMED",
            ":a":       sub,          // the actual agent's Cognito sub
            ":t":       now,
            ":pending": "PENDING",
          },
        }));
      } catch (err) {
        if (err.name === "ConditionalCheckFailedException") {
          return json(409, { error: "lead already claimed" });
        }
        throw err;
      }

      console.log(JSON.stringify({ level: "INFO", event: "LEAD_CLAIMED", teamId, leadId: leadSK, agentSub: sub, ts: now }));
      return json(200, { claimed: true, lead_id: leadSK });
    }

//It reads the team metadata and returns only the fields the dashboard needs    
    // ── Broker: GET /v1/team/status ─────────────────────────────────────────
    if (route === "GET /v1/team/status") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const res = await doc.send(new GetCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      }));
      if (!res.Item) return json(404, { error: "team not found" });
      assertOwnership([res.Item], teamId);
      const m = res.Item;
      return json(200, {
        team_id:             m.team_id,
        plan:                m.plan,
        subscription_status: m.subscription_status,
        fub_auth_method:     m.fub_auth_method ?? null,
        fub_connected_at:    m.fub_connected_at ?? null,
        email,
      });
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

    // ── Broker only: GET /v1/lpp/scores ─────────────────────────────────────
    if (route === "GET /v1/lpp/scores") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const res = await doc.send(new QueryCommand({
        TableName:                 process.env.TABLE_NAME,
        KeyConditionExpression:    "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
      }));
      assertOwnership(res.Items ?? [], teamId);
      return json(200, { agents: res.Items ?? [] });
    }

    // ── Broker: POST /v1/account/delete — purge the entire tenant ───────────
    // teamId is from the JWT (never the body), so a broker can only delete their
    // OWN account. Deletes are IAM-scoped to TEAM#<teamId>* by the tenant role's
    // LeadingKeys condition, so this physically cannot touch another tenant.
    if (route === "POST /v1/account/delete") {
      if (role !== "broker") return json(403, { error: "brokers only" });

      // Grab the subscription id before we wipe the team record.
      let subId = null;
      try {
        const meta = await doc.send(new GetCommand({
          TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
        }));
        subId = meta.Item?.stripe_subscription_id ?? null;
      } catch (e) { /* non-fatal */ }

      // 1) Purge every partition that belongs to this team (helpers are unit-tested).
      let deleted = 0;
      for (const pk of teamPartitions(teamId)) {
        let ExclusiveStartKey;
        do {
          const page = await doc.send(new QueryCommand({
            TableName:                 process.env.TABLE_NAME,
            KeyConditionExpression:    "PK = :pk",
            ExpressionAttributeValues: { ":pk": pk },
            ProjectionExpression:      "PK, SK",
            ExclusiveStartKey,
          }));
          const items = page.Items ?? [];
          assertAllOwned(items, teamId); // defense in depth on top of IAM LeadingKeys
          for (const RequestItems of toDeleteBatches(items, process.env.TABLE_NAME)) {
            await doc.send(new BatchWriteCommand({ RequestItems }));
            deleted += RequestItems[process.env.TABLE_NAME].length;
          }
          ExclusiveStartKey = page.LastEvaluatedKey;
        } while (ExclusiveStartKey);
      }

      // 2) Cancel the Stripe subscription so billing stops (best-effort).
      if (subId) {
        try {
          const stripeKey = JSON.parse(
            (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }))).SecretString
          ).secret_key;
          await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subId)}`, {
            method: "DELETE", headers: { Authorization: `Bearer ${stripeKey}` },
          });
        } catch (e) {
          console.log(JSON.stringify({ level: "WARN", event: "ACCOUNT_DELETE_STRIPE_FAILED", teamId, error: e.message, ts: Date.now() }));
        }
      }

      // 3) Delete the Cognito login (broker pool; username == email).
      if (email) {
        try {
          const poolId = await getBrokerPoolId();
          if (poolId) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: poolId, Username: email.toLowerCase() }));
        } catch (e) {
          if (e.name !== "UserNotFoundException")
            console.log(JSON.stringify({ level: "WARN", event: "ACCOUNT_DELETE_COGNITO_FAILED", teamId, error: e.message, ts: Date.now() }));
        }
      }

      console.log(JSON.stringify({ level: "INFO", event: "ACCOUNT_DELETED", teamId, items: deleted, ts: Date.now() }));

      // 4) Clear the session cookies so the browser is logged out.
      return {
        statusCode: 200,
        headers:    { "content-type": "application/json" },
        cookies: [
          "at_session=; Domain=.appointmentturn.com; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
          "at_auth=; Domain=.appointmentturn.com; Path=/; Max-Age=0; Secure; SameSite=Lax",
        ],
        body: JSON.stringify({ ok: true, deleted }),
      };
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
