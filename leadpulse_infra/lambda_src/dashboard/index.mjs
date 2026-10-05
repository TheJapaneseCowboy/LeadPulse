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
import { DynamoDBDocumentClient, QueryCommand, GetCommand, PutCommand, UpdateCommand, DeleteCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";  // FIX 3 — UpdateCommand added; BatchWriteCommand for account delete
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";           // FIX 2 — added
import { CognitoIdentityProviderClient, AdminDeleteUserCommand } from "@aws-sdk/client-cognito-identity-provider"; // account delete
import crypto                                 from "crypto";                                             // FIX 2 — added
import { S3Client, ListObjectsV2Command, GetObjectCommand, ListObjectVersionsCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3"; // KAN-69 — Archive view + purge sweep
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"; // durable Stripe-cancel intent (account delete)
import { teamPartitions, assertAllOwned, toDeleteBatches, archivePrefix, toS3DeleteBatches } from "./account_purge.mjs"; // account-delete (unit-tested, pure)
import { computeMetrics } from "./metrics.mjs"; // performance tiles (unit-tested, pure)
import { buildBillingSummary, portalSessionForm, validateCrmConfig } from "./billing_config.mjs"; // KAN-65 (pure, tested)
import { queryPages, leadsFeedParams } from "./paging.mjs"; // paginated reads + GSI1 recency feed (pure, tested)
import { fubUsersUrl, fubPageDone, fubUsersToAgents, rosterUpsertParams, validateNewAgent, validateAgentPatch, agentPatchParams, canActivate, validateTeamProfile, teamProfileParams, sanitizeAgent, FUB_PAGE_LIMIT, MAX_FUB_PAGES } from "./roster.mjs"; // team roster + FUB import (pure, tested)
import { isFubTokenExpired, basicAuthHeader, buildRefreshForm, mergeRefreshedCreds, buildBearerHeaders } from "./fub.mjs"; // FUB token helpers (byte-copy of fub_lead_worker/fub.mjs)
import { resolveView, simConfigItem, mockStatusFields, validateMockBody, SIMCONFIG_SK, MOCK_VIEW } from "./mock_view.mjs"; // dev real/mock view (pure, tested)
import { parseLeadId, leadDetailKeys, buildLeadDetail } from "./lead_detail.mjs"; // lead detail drawer (pure, tested)

const sts     = new STSClient({});
const sm      = new SecretsManagerClient({});   // FIX 2
const cognito = new CognitoIdentityProviderClient({});
const s3      = new S3Client({});               // KAN-69 — archive bucket (prefix scoped by JWT teamId in code)
const sqsBilling = new SQSClient({});           // durable Stripe-cancellation intents (account delete)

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

// ── Team roster helpers (roster routes below). FUB token handling mirrors
// fub_lead_worker/index.mjs; the refresh is written through the TENANT client
// so the LeadingKeys condition still applies. ────────────────────────────────
const FUB_TOKEN_URL = "https://app.followupboss.com/oauth/token";
const FUB_REFRESH_BUFFER_S = 120;
let _fubSec = null, _fubSecExp = 0;
async function getFubSecret() {
  if (_fubSec && Date.now() < _fubSecExp) return _fubSec;
  _fubSec = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_FUB }))).SecretString || "{}");
  _fubSecExp = Date.now() + 300_000;
  return _fubSec;
}

async function getTeamMeta(doc, teamId) {
  const r = await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
  if (r.Item) assertOwnership([r.Item], teamId);
  return r.Item ?? null;
}

async function listAgents(doc, teamId) {
  const res = await doc.send(new QueryCommand({
    TableName:                 process.env.TABLE_NAME,
    KeyConditionExpression:    "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":sk": "AGENT#" },
  }));
  const items = res.Items ?? [];
  assertOwnership(items, teamId);
  return items;
}

async function refreshFubToken(doc, team, teamId, sec) {
  const creds = team.fub_oauth_credentials || {};
  if (!creds.refresh_token) throw new Error("FUB OAuth: no refresh_token");
  const resp = await fetch(FUB_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(sec.oauth_client_id, sec.oauth_client_secret),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: buildRefreshForm(creds.refresh_token),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`FUB token refresh ${resp.status}: ${t.slice(0, 150)}`);
  }
  const nowS = Math.floor(Date.now() / 1000);
  const updated = mergeRefreshedCreds(await resp.json(), creds, nowS);
  await doc.send(new UpdateCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET fub_oauth_credentials = :c, updated_at = :n",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":c": updated, ":n": nowS },
  }));
  team.fub_oauth_credentials = updated;
  console.log(JSON.stringify({ level: "INFO", event: "FUB_TOKEN_REFRESHED", teamId, source: "dashboard", ts: nowS }));
  return updated.access_token;
}

/** Read-auth headers for the FUB data API, or null when FUB is not connected. */
async function fubReadHeaders(doc, team, teamId) {
  const method = team.fub_auth_method ?? (team.fub_api_key ? "api_key" : (team.fub_oauth_credentials?.access_token ? "oauth" : null));
  if (!method) return null;
  const sec = await getFubSecret();
  if (method === "api_key") {
    if (!team.fub_api_key) return null;
    const h = buildBearerHeaders({ accessToken: "", sysName: sec.x_system, sysKey: sec.x_system_key });
    h.Authorization = basicAuthHeader(team.fub_api_key, "");
    return h;
  }
  const creds = team.fub_oauth_credentials || {};
  if (!creds.access_token) return null;
  const nowS = Math.floor(Date.now() / 1000);
  const token = isFubTokenExpired(creds, nowS, FUB_REFRESH_BUFFER_S) ? await refreshFubToken(doc, team, teamId, sec) : creds.access_token;
  return buildBearerHeaders({ accessToken: token, sysName: sec.x_system, sysKey: sec.x_system_key });
}

function json(status, body) {
  return { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export const handler = async (event) => {
  const claims = getClaims(event);
  const { role, sub, email } = claims;
  if (!claims.teamId) return json(403, { error: "no tenant context" });

  const route = event.requestContext?.routeKey ?? `${event.httpMethod} ${event.path}`;

  // Dev real/mock switch (mock_view.mjs): `?view=mock` runs the request against
  // the sibling tenant TEAM#<id>-SIM. The tenant role is assumed with the
  // EFFECTIVE tenant id, so IAM LeadingKeys scope the request to that
  // partition — exactly as for a real tenant. Refused in prod by resolveView.
  const mv = resolveView({ query: event.queryStringParameters, environment: process.env.ENVIRONMENT, route, teamId: claims.teamId });
  const { teamId, realTeamId, view } = mv;
  if (mv.blocked) return json(409, { error: "not_in_mock_view", hint: "switch to real data for billing, CRM, import and account actions" });

  try {
    const doc = await tenantClient(teamId);

    // ── Broker: POST /v1/team/mock — opt this tenant in/out of the mock sibling ──
    // Writes TEAM#<id>/SIMCONFIG on the REAL partition; the dev simulator picks
    // it up on its next tick (gsi1pk = SIMCONFIG), creates TEAM#<id>-SIM and
    // backfills it. Nothing is created here. Not available in prod.
    if (route === "POST /v1/team/mock") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      if (process.env.ENVIRONMENT === "prod") return json(404, { error: "mock_unavailable" });
      let body; try { body = JSON.parse(event.body ?? "{}"); } catch { return json(400, { error: "invalid_body" }); }
      const v = validateMockBody(body);
      if (!v.ok) return json(400, { error: v.error });
      const prev = (await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: SIMCONFIG_SK } }))).Item ?? null;
      if (prev) assertOwnership([prev], teamId);
      const item = simConfigItem({ teamId, enabled: v.enabled, nowMs: Date.now(), previous: prev });
      await doc.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: item }));
      console.log(JSON.stringify({ level: "INFO", event: "MOCK_VIEW_CONFIG", teamId, enabled: v.enabled, ts: Date.now() }));
      return json(200, mockStatusFields({ view, realTeamId, config: item }));
    }

    // Mock view before the sibling exists: team/status answers with the opt-in
    // state so the page switch can say "generating"; every other route is 404.
    let mockConfig = null;
    if (view === MOCK_VIEW) {
      const simMeta = await getTeamMeta(doc, teamId);
      if (!simMeta) {
        if (route !== "GET /v1/team/status") return json(404, { error: "mock_unavailable" });
        const realDoc = await tenantClient(realTeamId);
        const cfg = (await realDoc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${realTeamId}`, SK: SIMCONFIG_SK } }))).Item ?? null;
        return json(200, { team_id: teamId, onboarding_complete: true, simulated: true, mock_available: false, email, ...mockStatusFields({ view, realTeamId, config: cfg }) });
      }
      mockConfig = { enabled: true, ready_at: simMeta.created_at ?? 1 };
    }

    // ── Performance metrics — four read-only tiles (KAN-21) ──────────────────
    if (route === "GET /v1/metrics") {
      // Paginated: one Query page is ≤ 1 MB, so a tenant with a few hundred
      // conversations would otherwise see tiles computed from a prefix of the
      // data. queryPages follows LastEvaluatedKey to the end (50-page cap).
      const q = (suffix) => queryPages((p) => doc.send(new QueryCommand(p)), {
        TableName: process.env.TABLE_NAME,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#${suffix}` },
      });
      // KAN-69: METADATA carries the lifetime leads_received_total counter so
      // the tile never decreases when leads age out of the 180-day hot window.
      const [leads, convTurns, appts, metaRes] = await Promise.all([
        q("LEAD"), q("CONV"), q("APPT"),
        doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } })),
      ]);
      assertOwnership(leads, teamId);
      assertOwnership(convTurns, teamId);
      assertOwnership(appts, teamId);
      const counters = { leads_received_total: metaRes.Item?.leads_received_total };
      return json(200, computeMetrics({ leads, convTurns, appts, counters }));
    }

    // ── Broker + Agent: GET /v1/leads ───────────────────────────────────────
    if (route === "GET /v1/leads" || route === "GET /v1/leads/mine") {
      // Ordered by creation time via lead-status-index (gsi1pk = TEAM#<id>#LEAD,
      // gsi1sk = created_at). The base-table SK is LEAD#<phone>, so querying it
      // "descending" sorted by phone number, not recency. Every LEAD writer
      // (ingest, missed_call, fub_lead_worker) sets gsi1pk/gsi1sk — enforced
      // in tests/dashboard_paging.test.mjs. /mine filters server-side, and a
      // FilterExpression is applied after Limit, so pages are followed until
      // 100 matching rows are collected or the feed is exhausted.
      const isMine = route.includes("mine");
      const params = leadsFeedParams({ tableName: process.env.TABLE_NAME, teamId, sub: isMine ? sub : null });
      const items  = await queryPages((p) => doc.send(new QueryCommand(p)), params, { maxItems: 100 });
      assertOwnership(items, teamId);
      return json(200, { items });
    }

    // ── Broker: POST /v1/leads/{leadId}/resume — lift a human-takeover pause ──
    // fub_lead_worker pauses the AI (TEAM#<id>#PAUSE / <phone>) when a FUB
    // agent texts the lead; FUB never says when they are done, so the broker
    // resumes here. leadId is LEAD#<phone> (gate.mjs / ai leadId derivation).
    if (route === "POST /v1/leads/{leadId}/resume") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const leadId = decodeURIComponent(event.pathParameters?.leadId ?? "");
      const phone  = leadId.replace(/^LEAD#/, "");
      // Keys are E.164 for every writer today; tolerate legacy raw formats, reject junk.
      if (!/^\+?[\d][\d\s().-]{6,20}$/.test(phone)) return json(400, { error: "invalid leadId" });
      await doc.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}#PAUSE`, SK: phone } }));
      try {
        await doc.send(new UpdateCommand({
          TableName: process.env.TABLE_NAME,
          Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${phone}` },
          UpdateExpression: "SET ai_paused = :f, ai_resumed_at = :n, updated_at = :n REMOVE ai_paused_reason",
          ConditionExpression: "attribute_exists(PK)",
          ExpressionAttributeValues: { ":f": false, ":n": new Date().toISOString() },
        }));
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return json(404, { error: "lead not found" });
        throw e;
      }
      console.log(JSON.stringify({ level: "INFO", event: "LEAD_AI_RESUMED", teamId, lead_id: `LEAD#${phone}`, ts: Date.now() }));
      return json(200, { ok: true, lead_id: `LEAD#${phone}` });
    }

    // ── Broker: GET /v1/leads/{leadId} — one lead, its transcript, appointment,
    // pause state and assigned agent (the Performance page drawer). Agents keep
    // reading the lead in Follow Up Boss; this shows what FUB cannot: AI state,
    // routing, claim, appointment. Read-only. See dashboard/lead_detail.mjs.
    if (route === "GET /v1/leads/{leadId}") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const phone = parseLeadId(decodeURIComponent(event.pathParameters?.leadId ?? ""));
      if (!phone) return json(400, { error: "invalid leadId" });
      const keys = leadDetailKeys(teamId, phone);
      const T = process.env.TABLE_NAME;
      const [leadRes, pauseRes, convItems, apptItems] = await Promise.all([
        doc.send(new GetCommand({ TableName: T, Key: keys.lead })),
        doc.send(new GetCommand({ TableName: T, Key: keys.pause })),
        queryPages((p) => doc.send(new QueryCommand(p)), {
          TableName: T, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": keys.conv.pk, ":sk": keys.conv.skPrefix },
        }, { maxItems: 500 }),
        queryPages((p) => doc.send(new QueryCommand(p)), {
          TableName: T, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": keys.appt.pk, ":sk": keys.appt.skPrefix },
        }, { maxItems: 20 }),
      ]);
      if (!leadRes.Item) return json(404, { error: "lead not found" });
      assertOwnership([leadRes.Item, ...(pauseRes.Item ? [pauseRes.Item] : []), ...convItems, ...apptItems], teamId);
      let agent = null;
      if (leadRes.Item.assigned_agent) {
        const a = await doc.send(new GetCommand({ TableName: T, Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${leadRes.Item.assigned_agent}` } }));
        if (a.Item) { assertOwnership([a.Item], teamId); agent = a.Item; }
      }
      return json(200, buildLeadDetail({ lead: leadRes.Item, convItems, apptItems, pause: pauseRes.Item ?? null, agent }));
    }

    // ── KAN-69: Archive — leads aged out of the 180-day hot window ──────────
    // Read-only. The S3 prefix is derived from the JWT teamId ONLY (Law 1);
    // no caller-supplied value ever reaches the key/prefix.
    if (route === "GET /v1/leads/archive") {
      const bucket = process.env.ARCHIVE_BUCKET;
      const next   = event.queryStringParameters?.next;
      const listed = await s3.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `archive/${teamId}/leads/`,
        MaxKeys: 50,
        ...(next ? { ContinuationToken: next } : {}),
      }));
      const items = await Promise.all((listed.Contents ?? []).map(async (o) => {
        const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.Key }));
        const rec = JSON.parse(await obj.Body.transformToString());
        return { ...rec.item, archived_at: rec.archived_at, archive_reason: rec.archive_reason };
      }));
      items.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
      return json(200, { items, next: listed.IsTruncated ? listed.NextContinuationToken : null });
    }

    if (route === "GET /v1/leads/archive/{phone}") {
      const bucket = process.env.ARCHIVE_BUCKET;
      const phone  = decodeURIComponent(event.pathParameters?.phone ?? "");
      if (!phone) return json(400, { error: "missing phone" });

      let lead;
      try {
        const obj = await s3.send(new GetObjectCommand({
          Bucket: bucket, Key: `archive/${teamId}/leads/${phone}.json`,
        }));
        lead = JSON.parse(await obj.Body.transformToString());
      } catch (err) {
        if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
          return json(404, { error: "not in archive" });
        }
        throw err;
      }

      // Full transcript — turn objects are named by epoch-ms, so the listing
      // (and a lexicographic sort) is chronological.
      const turns = [];
      let ContinuationToken;
      do {
        const page = await s3.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: `archive/${teamId}/conversations/${phone}/`, ContinuationToken,
        }));
        const bodies = await Promise.all((page.Contents ?? []).map(async (o) => {
          const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.Key }));
          return JSON.parse(await obj.Body.transformToString());
        }));
        turns.push(...bodies.map((r) => r.item));
        ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (ContinuationToken);
      turns.sort((a, b) => String(a.SK ?? "").localeCompare(String(b.SK ?? "")));

      return json(200, {
        lead: { ...lead.item, archived_at: lead.archived_at, archive_reason: lead.archive_reason },
        transcript: turns.map((t) => ({
          role: t.role, content: t.content, channel: t.channel ?? "sms",
          at: Number(String(t.SK ?? "").split("#").pop()) || null,
        })),
      });
    }

    // ── Agent (or solo broker, KAN-19): POST /v1/leads/claim ────────────────
    // FIX 1 — was: always return { claimed: true } with no verification or DB write
    if (route === "POST /v1/leads/claim") {
      // KAN-19: solo tenants have no agent roster — routing dispatches to the
      // broker with agent_id "SOLO_BROKER", and the broker completes the claim.
      if (role !== "agent" && role !== "broker") return json(403, { error: "agents only" });

      const { token } = JSON.parse(event.body ?? "{}");
      if (!token)    return json(400, { error: "missing token" });

      // FIX 1a — verify the JWT signed by the routing Lambda
      const jwtSecret = await getJwtSecret();
      const payload   = verifyClaimToken(token, jwtSecret);
      if (!payload)  return json(400, { error: "invalid or expired claim token" });

      // FIX 1b — assert the claimer is the one named in the token
      //           (prevents one agent from using another agent's claim link).
      // SOLO_BROKER tokens are claimable only by the tenant's broker (KAN-19);
      // brokers cannot use tokens issued to roster agents.
      const soloClaim = payload.agent_id === "SOLO_BROKER" && role === "broker";
      if (payload.agent_id !== sub && payload.agent_id !== "FAILOVER" && !soloClaim) {
        return json(403, { error: "token not issued to this agent" });
      }
      if (role === "broker" && !soloClaim) return json(403, { error: "agents only" });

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
        max_agents:          Number(m.max_agents) || 1,
        onboarding_complete: m.onboarding_complete === true,
        broker_name:         m.broker_name ?? null,
        brokerage_name:      m.brokerage_name ?? null,   // team profile (PUT /v1/team/profile)
        agent_name:          m.agent_name ?? null,
        ai_persona_name:     m.ai_persona_name ?? null,
        simulated:           m.simulated === true,         // dev simulator tenant: mock leads/agents, no carrier or CRM traffic
        email,
        mock_available:      view === MOCK_VIEW,
        // Dev real/mock switch state (mock_view.mjs). Real view reads the opt-in
        // row from this partition; mock view is by definition enabled + ready.
        ...mockStatusFields({ view, realTeamId, config: mockConfig ?? (await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: SIMCONFIG_SK } }))).Item ?? null }),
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

    // ── Team roster. Pilot model: agents come from FUB and never log in; the
    // broker decides who is in rotation. Items are the AGENT# rows routing,
    // escalation and LPP decay already read — see dashboard/roster.mjs. ──────

    if (route === "GET /v1/agents") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const [agents, meta] = await Promise.all([listAgents(doc, teamId), getTeamMeta(doc, teamId)]);
      return json(200, { agents: agents.map(sanitizeAgent), max_agents: Number(meta?.max_agents) || 1 });
    }

    if (route === "POST /v1/agents") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const v = validateNewAgent(JSON.parse(event.body ?? "{}"));
      if (!v.ok) return json(400, { error: v.error });
      const agent = { ...v.agent, agent_id: `m-${crypto.randomUUID()}` };
      await doc.send(new UpdateCommand(rosterUpsertParams(process.env.TABLE_NAME, teamId, agent, Date.now())));
      console.log(JSON.stringify({ level: "INFO", event: "AGENT_ADDED", teamId, agent_id: agent.agent_id, source: "manual", ts: Date.now() }));
      return json(201, { agent: sanitizeAgent({ ...agent, status: "INACTIVE", lpp_score: 5.0 }) });
    }

    if (route === "POST /v1/agents/import") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const team = await getTeamMeta(doc, teamId);
      if (!team) return json(404, { error: "team not found" });
      const headers = await fubReadHeaders(doc, team, teamId);
      if (!headers) return json(409, { error: "fub_not_connected" });

      const users = [];
      for (let page = 0, offset = 0; page < MAX_FUB_PAGES; page++, offset += FUB_PAGE_LIMIT) {
        const resp = await fetch(fubUsersUrl(offset, FUB_PAGE_LIMIT), { method: "GET", headers });
        if (!resp.ok) {
          const detail = await resp.text().catch(() => "");
          console.log(JSON.stringify({ level: "ERROR", event: "FUB_USERS_FETCH_FAILED", teamId, status: resp.status, detail: detail.slice(0, 200), ts: Date.now() }));
          return json(502, { error: "fub_users_unavailable", fub_status: resp.status });
        }
        const body = await resp.json();
        const batch = Array.isArray(body.users) ? body.users : [];
        users.push(...batch);
        if (fubPageDone(body._metadata, batch.length, offset)) break;
      }

      const agents = fubUsersToAgents(users);
      const now = Date.now();
      for (let i = 0; i < agents.length; i += 10) {
        await Promise.all(agents.slice(i, i + 10).map((a) =>
          doc.send(new UpdateCommand(rosterUpsertParams(process.env.TABLE_NAME, teamId, a, now)))));
      }
      console.log(JSON.stringify({ level: "INFO", event: "FUB_ROSTER_IMPORTED", teamId, fub_users: users.length, imported: agents.length, ts: now }));
      const after = await listAgents(doc, teamId);
      return json(200, { imported: agents.length, fub_users: users.length, agents: after.map(sanitizeAgent) });
    }

    if (route === "PATCH /v1/agents/{agentId}") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const agentId = decodeURIComponent(event.pathParameters?.agentId ?? "");
      if (!agentId) return json(400, { error: "missing agentId" });
      const v = validateAgentPatch(JSON.parse(event.body ?? "{}"));
      if (!v.ok) return json(400, { error: v.error });

      if (v.patch.status === "ACTIVE") {
        const [agents, meta] = await Promise.all([listAgents(doc, teamId), getTeamMeta(doc, teamId)]);
        const current = agents.find((a) => a.SK === `AGENT#${agentId}`);
        if (!current) return json(404, { error: "agent not found" });
        const gate = canActivate(agents, agentId, meta?.max_agents, v.patch.phone_number ?? current.phone_number);
        if (!gate.ok) return json(409, { error: gate.error, active: gate.active, max_agents: gate.max });
      }
      try {
        const res = await doc.send(new UpdateCommand(agentPatchParams(process.env.TABLE_NAME, teamId, agentId, v.patch, Date.now())));
        assertOwnership([res.Attributes], teamId);
        console.log(JSON.stringify({ level: "INFO", event: "AGENT_UPDATED", teamId, agent_id: agentId, patch: Object.keys(v.patch), ts: Date.now() }));
        return json(200, { agent: sanitizeAgent(res.Attributes) });
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return json(404, { error: "agent not found" });
        throw e;
      }
    }

    if (route === "DELETE /v1/agents/{agentId}") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const agentId = decodeURIComponent(event.pathParameters?.agentId ?? "");
      if (!agentId) return json(400, { error: "missing agentId" });
      try {
        await doc.send(new DeleteCommand({
          TableName: process.env.TABLE_NAME,
          Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
          ConditionExpression: "attribute_exists(PK)",
        }));
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return json(404, { error: "agent not found" });
        throw e;
      }
      console.log(JSON.stringify({ level: "INFO", event: "AGENT_REMOVED", teamId, agent_id: agentId, ts: Date.now() }));
      return json(200, { ok: true });
    }

    // ── Broker: PUT /v1/team/profile — the names the AI prompt reads (ai/index.mjs) ──
    if (route === "PUT /v1/team/profile") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const v = validateTeamProfile(JSON.parse(event.body ?? "{}"));
      if (!v.ok) return json(400, { error: v.error });
      try {
        await doc.send(new UpdateCommand(teamProfileParams(process.env.TABLE_NAME, teamId, v.fields, Date.now())));
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return json(404, { error: "team not found" });
        throw e;
      }
      console.log(JSON.stringify({ level: "INFO", event: "TEAM_PROFILE_UPDATED", teamId, fields: Object.keys(v.fields), ts: Date.now() }));
      return json(200, v.fields);
    }

    // ── KAN-65: Broker billing + CRM config (previously routed-but-unhandled) ──
    if (route === "GET /v1/billing") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const meta = await doc.send(new GetCommand({
        TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      }));
      if (!meta.Item) return json(404, { error: "team not found" });
      assertOwnership([meta.Item], teamId);
      return json(200, buildBillingSummary(meta.Item));
    }

    if (route === "POST /v1/billing") {
      // Opens a Stripe Billing Portal session (card update, invoices, cancel).
      if (role !== "broker") return json(403, { error: "brokers only" });
      const meta = await doc.send(new GetCommand({
        TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
      }));
      if (!meta.Item) return json(404, { error: "team not found" });
      assertOwnership([meta.Item], teamId);
      if (!meta.Item.stripe_customer_id) return json(409, { error: "no billing account on file" });

      const stripeKey = JSON.parse(
        (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }))).SecretString
      ).secret_key;
      const returnUrl = `${process.env.APP_BASE_URL ?? "https://app.appointmentturn.com"}/dashboard`;
      const resp = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
        method: "POST",
        headers: { Authorization: `Bearer ${stripeKey}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: portalSessionForm(meta.Item.stripe_customer_id, returnUrl),
      });
      if (!resp.ok) {
        const detail = await resp.text().catch(() => "");
        console.log(JSON.stringify({ level: "ERROR", event: "BILLING_PORTAL_FAILED", teamId, status: resp.status, detail: detail.slice(0, 200), ts: Date.now() }));
        return json(502, { error: "billing portal unavailable" });
      }
      const session = await resp.json();
      return json(200, { url: session.url });
    }

    if (route === "PUT /v1/config/crm") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const v = validateCrmConfig(JSON.parse(event.body ?? "{}"));
      if (!v.ok) return json(400, { error: v.error });
      await doc.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
        UpdateExpression: "SET crm_type = :c, updated_at = :t",
        ConditionExpression: "attribute_exists(PK)", // no upsert of a phantom team
        ExpressionAttributeValues: { ":c": v.crm_type, ":t": Date.now() },
      }));
      console.log(JSON.stringify({ level: "INFO", event: "CRM_TYPE_UPDATED", teamId, crm_type: v.crm_type, ts: Date.now() }));
      return json(200, { crm_type: v.crm_type });
    }

    // ── Broker: POST /v1/account/delete — purge the entire tenant ───────────
    // teamId is from the JWT (never the body), so a broker can only delete their
    // OWN account. Deletes are IAM-scoped to TEAM#<teamId>* by the tenant role's
    // LeadingKeys condition, so this physically cannot touch another tenant.
    if (route === "POST /v1/account/delete") {
      if (role !== "broker") return json(403, { error: "brokers only" });

      // Grab the subscription id + Twilio number sid before we wipe the team record.
      let subId = null, numberSid = null;
      try {
        const meta = await doc.send(new GetCommand({
          TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
        }));
        subId     = meta.Item?.stripe_subscription_id ?? null;
        numberSid = meta.Item?.twilio_number_sid      ?? null;
      } catch (e) { /* non-fatal */ }

      // 0a) DURABLE Twilio number-release intent (launch hardening). The purge
      // below deletes METADATA, so the monthly release sweep could never see
      // this number again — it would bill forever. Same queue/consumer/DLQ
      // guarantee as the Stripe cancel. Shape: billing_cleanup/stripe_cancel.mjs numberReleaseIntent.
      if (numberSid) {
        try {
          await sqsBilling.send(new SendMessageCommand({
            QueueUrl: process.env.BILLING_CLEANUP_QUEUE_URL,
            MessageBody: JSON.stringify({
              kind: "twilio_number_release",
              team_id: teamId,
              number_sid: numberSid,
              requested_at: new Date().toISOString(),
            }),
          }));
        } catch (e) {
          console.log(JSON.stringify({ level: "ERROR", event: "NUMBER_RELEASE_ENQUEUE_FAILED", teamId, numberSid, error: e.message, ts: Date.now() }));
        }
      }

      // 0) DURABLE cancellation intent, enqueued BEFORE any destructive step.
      // The billing_cleanup consumer retries until Stripe confirms, so billing
      // stops even if this Lambda dies mid-purge or the immediate cancel below
      // fails. Message shape must match billing_cleanup/stripe_cancel.mjs parseIntent.
      if (subId) {
        try {
          await sqsBilling.send(new SendMessageCommand({
            QueueUrl: process.env.BILLING_CLEANUP_QUEUE_URL,
            MessageBody: JSON.stringify({
              kind: "stripe_subscription_cancel",
              team_id: teamId,
              subscription_id: subId,
              requested_at: new Date().toISOString(),
            }),
          }));
        } catch (e) {
          console.log(JSON.stringify({ level: "ERROR", event: "BILLING_CLEANUP_ENQUEUE_FAILED", teamId, subId, error: e.message, ts: Date.now() }));
        }
      }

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

      // 1b) KAN-69: the team's S3 archive dies with the account. The bucket is
      // versioned, so versions AND delete markers must be removed — a purge
      // that leaves recoverable versions is not a purge. NOT best-effort: a
      // failure here throws (500) and the broker retries; the sweep is
      // idempotent. Note: the archiver skips user-initiated stream REMOVEs, so
      // the DynamoDB deletes above cannot resurrect data into the archive.
      let archiveDeleted = 0;
      {
        const bucket = process.env.ARCHIVE_BUCKET;
        let KeyMarker, VersionIdMarker;
        do {
          const page = await s3.send(new ListObjectVersionsCommand({
            Bucket: bucket, Prefix: archivePrefix(teamId), KeyMarker, VersionIdMarker,
          }));
          const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
            .map((v) => ({ Key: v.Key, VersionId: v.VersionId }));
          for (const batch of toS3DeleteBatches(objects)) {
            if (!batch.length) continue;
            await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }));
            archiveDeleted += batch.length;
          }
          KeyMarker       = page.IsTruncated ? page.NextKeyMarker : undefined;
          VersionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
        } while (KeyMarker);
        console.log(JSON.stringify({ level: "INFO", event: "ACCOUNT_ARCHIVE_PURGED", teamId, objects: archiveDeleted, ts: Date.now() }));
      }

      // 2) Cancel the Stripe subscription so billing stops (best-effort, but
      // FAILURES MUST BE VISIBLE — a silent miss keeps charging the customer).
      if (subId) {
        try {
          const stripeKey = JSON.parse(
            (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }))).SecretString
          ).secret_key;
          const resp = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subId)}`, {
            method: "DELETE", headers: { Authorization: `Bearer ${stripeKey}` },
          });
          if (!resp.ok) {
            const detail = await resp.text().catch(() => "");
            // 401 = wrong API key (account mismatch); 404 = sub not in this account.
            console.log(JSON.stringify({ level: "ERROR", event: "ACCOUNT_DELETE_STRIPE_FAILED", teamId, subId, status: resp.status, detail: detail.slice(0, 300), ts: Date.now() }));
          } else {
            console.log(JSON.stringify({ level: "INFO", event: "ACCOUNT_DELETE_STRIPE_CANCELED", teamId, subId, ts: Date.now() }));
          }
        } catch (e) {
          console.log(JSON.stringify({ level: "ERROR", event: "ACCOUNT_DELETE_STRIPE_FAILED", teamId, subId, error: e.message, ts: Date.now() }));
        }
      } else {
        // No stripe_subscription_id on METADATA — provisioning never recorded it
        // (typically: webhook misconfigured at signup time). Cancel manually in Stripe.
        console.log(JSON.stringify({ level: "WARN", event: "ACCOUNT_DELETE_NO_SUBSCRIPTION_ID", teamId, ts: Date.now() }));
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
