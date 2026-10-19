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
import { currentRules, validateIntakeRules, diffRules, intakeAuditEntry, intakeRulesUpdateParams, readbackMatches } from "./intake_rules.mjs"; // FUB intake allowlist (byte-identical copy of fub_lead_worker/intake_rules.mjs, drift-guarded)
import { activationState } from "./activation.mjs"; // lead-texting activation, derived from stored facts (pure, tested)
import { buildMailPayload, sendMail } from "./mailer.mjs"; // Resend: registration approved / lead texting active / action needed (byte-identical copy, drift-guarded)
import { emitAnalytics, ONBOARDING_VERSION, ACTIVATION_VERSION } from "./analytics.mjs"; // GA4: onboarding steps, registration, texting_activated (pure, tested, byte-identical copy)
import { queryPages, leadsFeedParams } from "./paging.mjs"; // paginated reads + GSI1 recency feed (pure, tested)
import { fubUsersUrl, fubPageDone, fubUsersToAgents, rosterUpsertParams, validateNewAgent, validateAgentPatch, agentPatchParams, canActivate, validateTeamProfile, teamProfileParams, sanitizeAgent, FUB_PAGE_LIMIT, MAX_FUB_PAGES } from "./roster.mjs"; // team roster + FUB import (pure, tested)
import { isFubTokenExpired, basicAuthHeader, buildRefreshForm, mergeRefreshedCreds, buildBearerHeaders } from "./fub.mjs"; // FUB token helpers (byte-copy of fub_lead_worker/fub.mjs)
import { resolveView, simConfigItem, mockStatusFields, validateMockBody, simConfigSkFor, MOCK_PROFILES, MOCK_VIEW } from "./mock_view.mjs"; // dev real/mock view + Solo|Team profile (pure, tested)
import { parseLeadId, leadDetailKeys, buildLeadDetail } from "./lead_detail.mjs"; // lead detail drawer (pure, tested)
import { verifyClaimToken, claimDecision, claimParams, isAlreadyClaimed, claimResponse } from "./claim.mjs"; // lead claim: session + public token routes (pure, tested)
import twilio from "twilio"; // A2P 10DLC registration: Trust Hub + number purchase (dashboard/registration.mjs, trusthub.mjs)
import { REGISTRATION_SK, PENDING_GSI_PK, STATUS as REG_STATUS, STAGE as REG_STAGE, validateRegistrationForm, draftItem, submittedItem, applyTransition, nextStep, publicRegistration, prefillFromTeam, pickPolicySids, missingSecretKeys, classifyTwilioError } from "./registration.mjs"; // pure, tested
import { RegistrationError, fileSecondaryProfile, submitProfile, fileA2PBrand, fileCampaign, attachNumber, purchaseNumber, fetchRemote } from "./trusthub.mjs"; // Twilio side effects, injected client, tested with a fake
import { trialEndOnSubmit, trialEndOnLive, provisionalExpired, stripeTrialEndForm, billingUpdateParams, remindersDue, reminderStampParams, billingMail, trialStartedSentence, BILLING_PROVISIONAL_GSI_PK, PHASES as BILLING_PHASES } from "./billing_trial.mjs"; // trial billing policy (pure, tested): provisional → trial at approval → paid

const sts     = new STSClient({});
const sm      = new SecretsManagerClient({});   // FIX 2
const cognito = new CognitoIdentityProviderClient({});
const s3      = new S3Client({});               // KAN-69 — archive bucket (prefix scoped by JWT teamId in code)
const sqsBilling = new SQSClient({});           // durable Stripe-cancellation intents (account delete)
// Registration poller only: ONE Query on lead-status-index (gsi1pk = REGISTRATION#PENDING),
// IAM-pinned to that partition. Every tenant read/write still goes through tenantClient().
const ddbPlain = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Twilio secret (env-scoped: prod leadpulse/twilio/main, dev leadpulse/dev/twilio/main).
// Credentials, ISV primary profile SID and policy overrides all come from here, so a
// separate prod Twilio account later is a secret value change only. 5-min cache.
let _twilioSec = null, _twilioSecExp = 0;
async function getTwilioSecret() {
  if (_twilioSec && Date.now() < _twilioSecExp) return _twilioSec;
  _twilioSec = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_TWILIO }))).SecretString || "{}");
  _twilioSecExp = Date.now() + 300_000;
  return _twilioSec;
}
const twilioClientFor = (t) => twilio(t.apiKeySid, t.apiKeySecret, { accountSid: t.accountSid });
let _policies = null, _policiesExp = 0;
async function policySidsFor(client, secret) {
  if (!_policies || Date.now() > _policiesExp) {
    try { _policies = await client.trusthub.v1.policies.list({ limit: 50 }); }
    catch (e) { _policies = []; console.log(JSON.stringify({ level: "WARN", event: "A2P_POLICY_LIST_FAILED", error: e.message, ts: Date.now() })); }
    _policiesExp = Date.now() + 3_600_000;
  }
  return pickPolicySids(_policies, secret);
}
const regLog = (o) => console.log(JSON.stringify({ level: o.level ?? "INFO", ...o, ts: Date.now() }));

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

// FIX 1 — claim token verifier: verifyClaimToken lives in ./claim.mjs (pure,
// tested) and is shared by the session and public token claim routes.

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

/**
 * Dev mock-view opt-in rows on the REAL partition, one per profile
 * ({ team: row|null, solo: row|null }). `overrides` replaces a profile's row
 * with one just written so the response reflects it without a re-read.
 */
async function mockConfigs(doc, teamId, overrides = {}) {
  const out = {};
  await Promise.all(MOCK_PROFILES.map(async (p) => {
    if (overrides[p] !== undefined) { out[p] = overrides[p]; return; }
    const r = await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: simConfigSkFor(p) } }));
    if (r.Item) assertOwnership([r.Item], teamId);
    out[p] = r.Item ?? null;
  }));
  return out;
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

// ── A2P 10DLC registration (registration.mjs decides, trusthub.mjs calls Twilio) ──
async function getRegistration(doc, teamId) {
  const r = await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: REGISTRATION_SK } }));
  if (r.Item) assertOwnership([r.Item], teamId);
  return r.Item ?? null;
}
const putRegistration = (doc, item) => doc.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: item }));

// ── Registration outcome e-mails (broker). Sent on the ONE transition that
// changes the registration's status (live / rejected / error), so a poll tick
// that merely waits never mails. "Approved" and "active" are distinct on
// purpose: approval alone does not announce lead texting if setup is still
// missing — the mail names the next step instead. Non-fatal: a mail failure
// never blocks the state write (already persisted by the caller).
// ── GA4 sales intelligence (server events; analytics.mjs enforces consent,
// test-tenant exclusion, PII allowlists and per-transition dedup) ───────────
let _ga4 = null, _ga4Exp = 0;
async function ga4Secret() {
  if (Date.now() < _ga4Exp) return _ga4;
  try { _ga4 = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_GA4 || "leadpulse/ga4/main" }))).SecretString || "{}"); }
  catch { _ga4 = null; }
  _ga4Exp = Date.now() + 300_000;
  return _ga4;
}
const ga4 = (doc, teamId, team, event, params, transition = "once") =>
  emitAnalytics({ ddb: doc, PutCommand, getSecret: ga4Secret, teamId, team, event, params, transition, log: (o) => console.log(JSON.stringify(o)) });
/** texting_activated — FIRST time every condition holds; later recoveries never re-emit (dedup "once"). */
async function emitActivatedIfReady(doc, teamId, team, activation) {
  if (!activation?.lead_texting_active) return;
  const since = Number(team?.created_at) || Date.now();
  await ga4(doc, teamId, team, "texting_activated", { plan_id: team?.plan ?? "team", elapsed_seconds: Math.max(0, Math.round((Date.now() - since) / 1000)), activation_version: ACTIVATION_VERSION }, "once");
}
async function recomputeAndEmitActivation(doc, teamId) {
  const fresh = await getTeamMeta(doc, teamId);
  if (!fresh) return;
  const [agents, registration] = await Promise.all([listAgents(doc, teamId), getRegistration(doc, teamId)]);
  await emitActivatedIfReady(doc, teamId, fresh, activationState({ team: fresh, agentsCount: agents.length, rules: currentRules(fresh), registration }));
}

let _resendKey = null, _resendExp = 0;
async function resendKey() {
  if (_resendKey && Date.now() < _resendExp) return _resendKey;
  try {
    const raw = (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_RESEND || "leadpulse/resend/main" }))).SecretString || "{}";
    _resendKey = JSON.parse(raw).api_key ?? null; _resendExp = Date.now() + 300_000;
  } catch { _resendKey = null; }
  return _resendKey;
}

// ── Trial billing (billing_trial.mjs decides; this does the Stripe + DynamoDB
// I/O). Never throws: a billing side effect must not undo a registration write
// that already happened. Stripe is written first because the charge date lives
// there; METADATA mirrors it for the reminder pass and the dashboard.
const BILLING_MAIL_FROM = "AppointmentTurn <support@appointmentturn.com>";
let _stripeKey = null, _stripeKeyExp = 0;
async function stripeSecretKey() {
  if (_stripeKey && Date.now() < _stripeKeyExp) return _stripeKey;
  _stripeKey = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE }))).SecretString || "{}").secret_key ?? null;
  _stripeKeyExp = Date.now() + 300_000;
  return _stripeKey;
}
async function stripeMoveTrialEnd(subscriptionId, trialEndMs) {
  const key = await stripeSecretKey();
  if (!key) return { ok: false, status: 0, error: "stripe secret key unavailable" };
  const resp = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: stripeTrialEndForm(trialEndMs),
  });
  if (!resp.ok) { const detail = await resp.text().catch(() => ""); return { ok: false, status: resp.status, error: String(detail).slice(0, 200) }; }
  return { ok: true, status: resp.status };
}
/** Apply one billing decision. Returns { phase, trial_end } as stored, or null when nothing was written. */
async function applyBillingDecision(doc, teamId, team, decision, source) {
  try {
    const now = Date.now();
    if (decision.update) {
      if (!team?.stripe_subscription_id) { regLog({ level: "ERROR", event: "BILLING_TRIAL_NO_SUBSCRIPTION", teamId, source, reason: decision.reason }); return null; }
      const r = await stripeMoveTrialEnd(team.stripe_subscription_id, decision.trial_end);
      if (!r.ok) { regLog({ level: "ERROR", event: "BILLING_TRIAL_STRIPE_FAILED", teamId, source, reason: decision.reason, status: r.status, error: r.error }); return null; }
    }
    const phase = decision.phase ?? BILLING_PHASES.PROVISIONAL;
    const trialEnd = decision.update ? decision.trial_end : (team?.trial_end ?? null);
    await doc.send(new UpdateCommand(billingUpdateParams({ tableName: process.env.TABLE_NAME, teamId, phase, trialEndMs: decision.update ? decision.trial_end : null, nowMs: now })));
    regLog({ event: "BILLING_TRIAL_TRANSITION", teamId, source, reason: decision.reason, phase, trial_end: trialEnd });
    return { phase, trial_end: trialEnd };
  } catch (err) {
    regLog({ level: "ERROR", event: "BILLING_TRIAL_FAILED", teamId, source, error: err.message });
    return null;
  }
}
/** Registration submitted inside the provisional period: nobody is charged while the carriers review. */
async function extendTrialOnSubmit(doc, teamId, team) {
  const d = trialEndOnSubmit(team);
  if (!d.update) { regLog({ event: "BILLING_TRIAL_SUBMIT_NOOP", teamId, reason: d.reason }); return null; }
  return applyBillingDecision(doc, teamId, team, d, "submit");
}
/** Registration approved: the 7-day trial starts now; a tenant already charged is simply marked paid. */
async function startTrialOnLive(doc, teamId, team) {
  const d = trialEndOnLive(team);
  if (d.reason === "not_provisional") return null;
  return applyBillingDecision(doc, teamId, team, d, "live");
}
const APP_URL = process.env.APP_BASE_URL || "https://app.appointmentturn.com";
export function registrationMail({ transition, team, activation }) {
  const to = team?.broker_email;
  if (!to) return null;
  const first = String(team?.broker_name ?? "").split(" ")[0];
  const hi = `Hi${first ? " " + first : ""},`;
  const dash = `${APP_URL}/dashboard`;
  if (transition === "live") {
    // Trial policy (2026-10-19): approval starts the 7-day trial; the card-network
    // rule wants the charge date and amount in the mail that opens a trial of
    // 7 days or less, so the sentence rides the approval mail.
    const billing = team?.billing_phase === "trial" ? `\n\n${trialStartedSentence(team)}` : "";
    if (activation?.lead_texting_active) {
      return { to, subject: "Lead texting is active", kind: "activated",
        text: `${hi}\n\nYour business texting registration is approved and every setup step is complete. From now on, new Follow Up Boss leads from your chosen sources are texted automatically during allowed hours.${billing}\n\nDashboard: ${dash}\n\nReply to this e-mail if anything looks off.` };
    }
    const next = activation?.next?.action || (activation?.next ? `Next step: ${activation.next.label}.` : "Finish setup in your dashboard.");
    return { to, subject: "Business texting approved — one more step before leads are texted", kind: "approved",
      text: `${hi}\n\nThe carriers approved your business texting registration. Lead texting is not on yet: ${next}${billing}\n\nDashboard: ${dash}` };
  }
  if (transition === "reject") {
    return { to, subject: "Action needed: your business texting registration was not accepted", kind: "action_needed",
      text: `${hi}\n\nThe carriers did not accept your business texting registration.${team?._reason ? " Reason: " + team._reason : ""} Open the dashboard, correct the details and resubmit; nothing else in your setup is lost.\n\nDashboard: ${dash}` };
  }
  if (transition === "error") {
    return { to, subject: "Action needed: business texting registration hit an error", kind: "action_needed",
      text: `${hi}\n\nYour business texting registration stopped on a provider error. Open the dashboard and press Retry; if it fails again, reply to this e-mail and support will pick it up with the diagnostics.\n\nDashboard: ${dash}` };
  }
  return null;
}
async function notifyRegistration({ doc, teamId, team, next, transition }) {
  try {
    if (!["live", "reject", "error"].includes(transition?.type)) return;
    const fresh = (await getTeamMeta(doc, teamId)) ?? team;   // a2p_status/messaging_service_sid were just written
    const [agents] = await Promise.all([listAgents(doc, teamId)]);
    const activation = activationState({ team: fresh, agentsCount: agents.length, rules: currentRules(fresh), registration: next });
    const mail = registrationMail({ transition: transition.type, team: { ...fresh, _reason: transition.reason ?? null }, activation });
    if (!mail) return;
    const r = await sendMail(buildMailPayload({ to: mail.to, subject: mail.subject, text: mail.text, from: "AppointmentTurn <support@appointmentturn.com>" }), await resendKey());
    regLog({ event: r.ok ? "A2P_MAIL_SENT" : "A2P_MAIL_FAILED", level: r.ok ? "INFO" : "ERROR", teamId, kind: mail.kind, error: r.error ?? null });
  } catch (err) {
    regLog({ level: "ERROR", event: "A2P_MAIL_FAILED", teamId, error: err.message });
  }
}

// Advance one in-review registration by one step. Transient Twilio failures
// (429/5xx/network) leave it in review for the next tick; permanent ones mark
// it `error` so the broker sees it and can retry (the chain resumes from the
// stored SIDs). Returns the stored item.
async function advanceRegistration({ doc, teamId, item, team, client, secret }) {
  const now = Date.now();
  let remote = {};
  try { remote = await fetchRemote({ client, item }); }
  catch (err) {
    const c = classifyTwilioError(err);
    const next = applyTransition(item, c.transient ? { type: "transient", message: c.message } : { type: "error", ...c }, now);
    await putRegistration(doc, next);
    regLog({ level: "ERROR", event: "A2P_FETCH_FAILED", teamId, stage: item.stage, ...c });
    return next;
  }
  const step = nextStep({ item, remote });
  const notifyEmail = secret.notification_email || process.env.SES_FROM_ADDRESS || "support@appointmentturn.com";
  const mock = String(secret.registration_mock ?? "") === "true";
  let transition;
  try {
    switch (step.action) {
      case "none":   return item;
      case "wait":   transition = { type: "wait", note: step.note }; break;
      case "reject": transition = { type: "reject", source: step.source, reason: step.reason }; break;
      case "submit_profile": {
        const policies = await policySidsFor(client, secret);
        await submitProfile({ client, policySid: policies.secondary_profile, ids: item.twilio });
        transition = { type: "wait" };
        break;
      }
      case "create_brand": {
        const policies = await policySidsFor(client, secret);
        const r = await fileA2PBrand({ client, secret, policySid: policies.a2p_messaging, teamId, fields: item.fields, notifyEmail, ids: item.twilio, reregister: item.resubmit_of?.source === "brand" && !item.twilio?.brand_reregistered, mock, log: regLog });
        const twilioIds = { ...r.ids }; // never undefined values: the document client marshaller rejects them
        if (!r.waiting && item.resubmit_of?.source === "brand") twilioIds.brand_reregistered = true;
        transition = r.waiting ? { type: "wait", twilio: twilioIds, note: "A2P messaging profile pending" } : { type: "stage", stage: REG_STAGE.BRAND, twilio: twilioIds, detail: "brand filed with the registry" };
        break;
      }
      case "create_campaign": {
        const ids = await fileCampaign({ client, secret, teamId, fields: item.fields, ids: item.twilio, recreate: item.resubmit_of?.source === "campaign" && !item.twilio?.campaign_recreated, mock, log: regLog });
        if (item.resubmit_of?.source === "campaign") ids.campaign_recreated = true;
        transition = { type: "stage", stage: REG_STAGE.CAMPAIGN, twilio: ids, detail: "campaign submitted to carriers" };
        break;
      }
      case "attach_number": {
        if (!team?.twilio_number_sid) {
          const smsUrl = process.env.TWILIO_INBOUND_WEBHOOK_URL;
          const bought = await purchaseNumber({ client, secret, fields: item.fields, smsUrl, voiceUrl: process.env.TWILIO_VOICE_WEBHOOK_URL ?? null, log: regLog });
          if (!bought) { transition = { type: "stage", stage: REG_STAGE.NUMBER, detail: "no local number available; retrying" }; break; }
          await doc.send(new UpdateCommand({
            TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
            UpdateExpression: "SET twilio_number = :n, twilio_number_sid = :s, updated_at = :t",
            ExpressionAttributeValues: { ":n": bought.phoneNumber, ":s": bought.sid, ":t": now },
          }));
          team = { ...team, twilio_number: bought.phoneNumber, twilio_number_sid: bought.sid };
        }
        await attachNumber({ client, secret, team, messagingServiceSid: item.twilio.messaging_service_sid, log: regLog });
        await doc.send(new UpdateCommand({
          TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
          UpdateExpression: "SET messaging_service_sid = :m, a2p_status = :l, updated_at = :t",
          ExpressionAttributeValues: { ":m": item.twilio.messaging_service_sid, ":l": REG_STATUS.LIVE, ":t": now },
        }));
        transition = { type: "live" };
        break;
      }
      default: transition = { type: "wait", note: `unknown action ${step.action}` };
    }
  } catch (err) {
    const c = classifyTwilioError(err);
    transition = c.transient && !(err instanceof RegistrationError) ? { type: "transient", message: c.message, twilio: err.ids ?? {} } : { type: "error", ...c, twilio: err.ids ?? {} };
    regLog({ level: "ERROR", event: "A2P_STEP_FAILED", teamId, action: step.action, ...c });
  }
  const next = applyTransition(item, transition, now);
  await putRegistration(doc, next);
  if (transition.type !== "wait" && transition.type !== "transient") regLog({ event: "A2P_REGISTRATION_TRANSITION", teamId, action: step.action, to: transition.type, status: next.status, stage: next.stage });
  // Approval starts the 7-day trial (Stripe trial_end moved, METADATA mirrored)
  // BEFORE the approval mail is built, so the mail carries the charge date.
  if (transition.type === "live") await startTrialOnLive(doc, teamId, team);
  await notifyRegistration({ doc, teamId, team, next, transition });
  // GA4 registration_status_changed: only on an authoritative stage/status
  // change (never on a wait tick); deduplicated per status+stage+transition.
  if (["stage", "live", "reject", "error"].includes(transition.type)) {
    const reason_code = transition.type === "reject" ? `rejected_${transition.source ?? "unknown"}` : transition.type === "error" ? "provider_error" : undefined;
    await ga4(doc, teamId, team, "registration_status_changed", { registration_stage: next.stage ?? null, status: next.status, reason_code }, `${next.status}#${next.stage ?? "-"}#${transition.type}`);
    if (transition.type === "live") await recomputeAndEmitActivation(doc, teamId);
  }
  return next;
}

// EventBridge: {action:"registration_poll"} every 15 minutes. One index Query,
// then each tenant through its own scoped role.
async function runRegistrationPoll() {
  const pending = await ddbPlain.send(new QueryCommand({
    TableName: process.env.TABLE_NAME, IndexName: "lead-status-index",
    KeyConditionExpression: "gsi1pk = :pk", ExpressionAttributeValues: { ":pk": PENDING_GSI_PK }, Limit: 100,
  }));
  const rows = pending.Items ?? [];
  if (!rows.length) { regLog({ event: "A2P_POLL_EMPTY" }); return { checked: 0 }; }
  const secret = await getTwilioSecret();
  const missing = missingSecretKeys(secret);
  if (missing.length) { regLog({ level: "ERROR", event: "A2P_POLL_NOT_CONFIGURED", missing }); return { checked: 0, missing }; }
  const client = twilioClientFor(secret);
  let advanced = 0, failed = 0;
  for (const row of rows) {
    const teamId = row.team_id;
    try {
      const doc  = await tenantClient(teamId);
      const item = await getRegistration(doc, teamId);
      if (!item || item.status !== REG_STATUS.IN_REVIEW) continue;
      const team = await getTeamMeta(doc, teamId);
      await advanceRegistration({ doc, teamId, item, team, client, secret });
      advanced++;
    } catch (err) {
      failed++;
      regLog({ level: "ERROR", event: "A2P_POLL_TENANT_FAILED", teamId, error: err.message });
    }
  }
  regLog({ event: "A2P_POLL", pending: rows.length, advanced, failed });
  return { checked: rows.length, advanced, failed };
}

// Billing reminder pass (same EventBridge tick). One Query on lead-status-index
// (gsi1pk = BILLING#PROVISIONAL, IAM-pinned like the registration partition)
// finds every tenant still inside its provisional trial; billing_trial.mjs
// decides what, if anything, is due. A tenant whose provisional period ended
// leaves the partition as "paid" (Stripe ran the charge); nothing else is
// written for it.
async function runBillingReminders() {
  let rows = [];
  try {
    const res = await ddbPlain.send(new QueryCommand({
      TableName: process.env.TABLE_NAME, IndexName: "lead-status-index",
      KeyConditionExpression: "gsi1pk = :pk", ExpressionAttributeValues: { ":pk": BILLING_PROVISIONAL_GSI_PK }, Limit: 100,
    }));
    rows = res.Items ?? [];
  } catch (err) {
    regLog({ level: "ERROR", event: "BILLING_POLL_QUERY_FAILED", error: err.message });
    return { provisional: 0, mailed: 0, expired: 0, failed: 1 };
  }
  let mailed = 0, expired = 0, failed = 0;
  for (const row of rows) {
    const teamId = row.team_id;
    try {
      const doc  = await tenantClient(teamId);
      const team = await getTeamMeta(doc, teamId);
      if (!team) continue;
      const now = Date.now();
      if (provisionalExpired(team, now)) {
        await doc.send(new UpdateCommand(billingUpdateParams({ tableName: process.env.TABLE_NAME, teamId, phase: BILLING_PHASES.PAID, nowMs: now })));
        regLog({ event: "BILLING_TRIAL_TRANSITION", teamId, source: "poll", reason: "provisional_expired", phase: BILLING_PHASES.PAID, trial_end: team.trial_end ?? null });
        expired++;
        continue;
      }
      const registration = await getRegistration(doc, teamId);
      for (const due of remindersDue({ team, registration, nowMs: now })) {
        const mail = billingMail({ kind: due.kind, team, dashboardUrl: `${APP_URL}/dashboard` });
        if (!mail) { regLog({ level: "WARN", event: "BILLING_MAIL_NO_ADDRESS", teamId, kind: due.kind }); continue; }
        const r = await sendMail(buildMailPayload({ to: mail.to, subject: mail.subject, text: mail.text, from: BILLING_MAIL_FROM }), await resendKey());
        regLog({ event: r.ok ? "BILLING_MAIL_SENT" : "BILLING_MAIL_FAILED", level: r.ok ? "INFO" : "ERROR", teamId, kind: due.kind, error: r.error ?? null });
        if (!r.ok) continue; // unstamped: retried on the next tick
        await doc.send(new UpdateCommand(reminderStampParams({ tableName: process.env.TABLE_NAME, teamId, kind: due.kind, trialEndMs: due.trial_end ?? null, nowMs: now })));
        mailed++;
      }
    } catch (err) {
      failed++;
      regLog({ level: "ERROR", event: "BILLING_POLL_TENANT_FAILED", teamId, error: err.message });
    }
  }
  regLog({ event: "BILLING_POLL", provisional: rows.length, mailed, expired, failed });
  return { provisional: rows.length, mailed, expired, failed };
}

function json(status, body) {
  return { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

// ── Lead claim: the ONE conditional CLAIMED write, shared by both claim routes ──
// claimParams (claim.mjs) carries ConditionExpression routing_status = PENDING,
// so a replayed token / second tap / losing agent gets 409, never a re-claim.
async function performClaim(doc, { teamId, leadId, agentId, via }) {
  const now = Date.now();
  let res;
  try {
    res = await doc.send(new UpdateCommand(claimParams({ tableName: process.env.TABLE_NAME, teamId, leadId, agentId, nowMs: now })));
  } catch (err) {
    if (isAlreadyClaimed(err)) return json(409, { error: "lead already claimed" });
    throw err;
  }
  const item = res?.Attributes ?? null;
  if (item) assertOwnership([item], teamId); // Law 8
  console.log(JSON.stringify({ level: "INFO", event: "LEAD_CLAIMED", teamId, leadId, agentSub: agentId, via, ts: now }));
  return json(200, claimResponse(leadId, item));
}

// ── PUBLIC: POST /v1/leads/claim/token — one-tap claim from the SMS link ──────
// Roster agents have no Cognito session, so the signed 180 s claim token is the
// credential (apigateway.tf leads_claim_token, authorization NONE; the page is
// code/dashboard/claim.html). The tenant is the token's team_id: the tenant
// role is assumed with it, so IAM scopes the write to that partition (Law 1).
async function claimByToken(event) {
  let body;
  try { body = JSON.parse(event.body ?? "{}"); } catch { return json(400, { error: "invalid_body" }); }
  const token = body?.token;
  if (!token || typeof token !== "string") return json(400, { error: "missing token" });

  const payload  = verifyClaimToken(token, await getJwtSecret());
  const decision = claimDecision({ payload, via: "token" });
  if (!decision.ok) return json(decision.status, { error: decision.error });

  const doc = await tenantClient(decision.teamId);
  return performClaim(doc, { ...decision, via: "token" });
}

export const handler = async (event) => {
  // EventBridge poller (eventbridge.tf registration_poll) — no API Gateway context, no claims.
  if (event?.action === "registration_poll" && !event.requestContext) {
    const poll = await runRegistrationPoll();
    const billing = await runBillingReminders(); // same 15-minute tick; idempotent through METADATA stamps
    return { ...poll, billing };
  }

  const route = event.requestContext?.routeKey ?? `${event.httpMethod} ${event.path}`;

  // Public token claim is dispatched BEFORE the tenant-context check: there are
  // no authorizer claims on this route. POST only — a GET never claims.
  if (route === "POST /v1/leads/claim/token") return claimByToken(event);

  const claims = getClaims(event);
  const { role, sub, email } = claims;
  if (!claims.teamId) return json(403, { error: "no tenant context" });

  // Dev real/mock switch (mock_view.mjs): `?view=mock` runs the request against
  // the sibling tenant TEAM#<id>-SIM (or TEAM#<id>-SIM-SOLO with &profile=solo).
  // The tenant role is assumed with the
  // EFFECTIVE tenant id, so IAM LeadingKeys scope the request to that
  // partition — exactly as for a real tenant. Refused in prod by resolveView.
  const mv = resolveView({ query: event.queryStringParameters, environment: process.env.ENVIRONMENT, route, teamId: claims.teamId });
  const { teamId, realTeamId, view } = mv;
  const profile = mv.profile ?? "team";   // mock profile in use (Solo | Team switch); Team when not in mock view
  if (mv.blocked) return json(409, { error: "not_in_mock_view", hint: "switch to real data for billing, CRM, import and account actions" });

  try {
    const doc = await tenantClient(teamId);

    // ── Broker: POST /v1/team/mock — opt this tenant in/out of the mock sibling ──
    // Writes TEAM#<id>/SIMCONFIG on the REAL partition; the dev simulator picks
    // it up on its next tick (gsi1pk = SIMCONFIG), creates the sibling of the
    // requested profile (TEAM#<id>-SIM or TEAM#<id>-SIM-SOLO) and
    // backfills it. Nothing is created here. Not available in prod.
    if (route === "POST /v1/team/mock") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      if (process.env.ENVIRONMENT === "prod") return json(404, { error: "mock_unavailable" });
      let body; try { body = JSON.parse(event.body ?? "{}"); } catch { return json(400, { error: "invalid_body" }); }
      const v = validateMockBody(body);
      if (!v.ok) return json(400, { error: v.error });
      // One opt-in row per profile (SIMCONFIG = Team, SIMCONFIG#SOLO = Solo); the
      // simulator generates each sibling on its next tick.
      const prev = (await doc.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: simConfigSkFor(v.profile) } }))).Item ?? null;
      if (prev) assertOwnership([prev], teamId);
      const item = simConfigItem({ teamId, enabled: v.enabled, nowMs: Date.now(), previous: prev, profile: v.profile });
      await doc.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: item }));
      console.log(JSON.stringify({ level: "INFO", event: "MOCK_VIEW_CONFIG", teamId, enabled: v.enabled, profile: v.profile, ts: Date.now() }));
      const configs = await mockConfigs(doc, teamId, { [v.profile]: item });
      return json(200, mockStatusFields({ view, realTeamId, profile: v.profile, configs }));
    }

    // Mock view before the sibling exists: team/status answers with the opt-in
    // state so the page switch can say "generating"; every other route is 404.
    let mockConfigsKnown = null;
    if (view === MOCK_VIEW) {
      const simMeta = await getTeamMeta(doc, teamId);
      if (route === "GET /v1/team/status") {
        // The opt-in rows live on the REAL partition: read them through the real
        // tenant's role so the switch can show both profiles' state.
        const realDoc = await tenantClient(realTeamId);
        mockConfigsKnown = await mockConfigs(realDoc, realTeamId, {});
        // The sibling in use exists, so its profile is ready whatever its opt-in row says.
        if (simMeta) mockConfigsKnown[profile] = { ...(mockConfigsKnown[profile] ?? {}), enabled: true, ready_at: mockConfigsKnown[profile]?.ready_at ?? simMeta.created_at ?? 1 };
      }
      if (!simMeta) {
        if (route !== "GET /v1/team/status") return json(404, { error: "mock_unavailable" });
        return json(200, { team_id: teamId, onboarding_complete: true, simulated: true, mock_available: false, email, ...mockStatusFields({ view, realTeamId, profile, configs: mockConfigsKnown }) });
      }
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

      // FIX 1a — verify the JWT signed by the routing Lambda (claim.mjs, shared
      //           with the public token route).
      const payload = verifyClaimToken(token, await getJwtSecret());

      // FIX 1b/1c — the claimer must be the one named in the token (or FAILOVER /
      //           the solo broker), and the token's team must be this tenant
      //           (Law 1). Rules live in claimDecision so both routes agree.
      const decision = claimDecision({ payload, via: "session", teamId, role, sub });
      if (!decision.ok) {
        if (decision.event) console.log(JSON.stringify({ level: "ERROR", event: decision.event, teamId, token_team: payload?.team_id, ts: Date.now() }));
        return json(decision.status, { error: decision.error });
      }

      // FIX 1d — write CLAIMED atomically; assigned_agent = the caller's sub.
      return performClaim(doc, { ...decision, via: "session" });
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
      // Lead-texting activation: derived here on every call from the stored
      // facts (activation.mjs); the senders and the FUB worker apply the same
      // rule, so this flag can never be greener than what actually sends.
      const [agents, registration] = await Promise.all([listAgents(doc, teamId), getRegistration(doc, teamId)]);
      const activation = activationState({ team: m, agentsCount: agents.length, rules: currentRules(m), registration });
      await emitActivatedIfReady(doc, teamId, m, activation); // first observation of "all conditions true" (FUB connect lands here too)
      return json(200, {
        team_id:             m.team_id,
        plan:                m.plan,
        subscription_status: m.subscription_status,
        activation,                                        // { lead_texting_active, missing, next, waiting_on_carrier, steps }
        a2p_status:          m.a2p_status ?? null,
        billing_phase:       m.billing_phase ?? null,  // provisional | trial | paid (billing_trial.mjs)
        trial_end:           m.trial_end ?? null,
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
        // Dev real/mock switch state (mock_view.mjs), both profiles. Real view
        // reads the opt-in rows from this partition; in mock view the sibling in
        // use is by definition enabled + ready.
        ...mockStatusFields({ view, realTeamId, profile, configs: mockConfigsKnown ?? (await mockConfigs(doc, teamId, {})) }),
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
      const rosterBefore = (await listAgents(doc, teamId)).length;
      await doc.send(new UpdateCommand(rosterUpsertParams(process.env.TABLE_NAME, teamId, agent, Date.now())));
      console.log(JSON.stringify({ level: "INFO", event: "AGENT_ADDED", teamId, agent_id: agent.agent_id, source: "manual", ts: Date.now() }));
      if (rosterBefore === 0) { // GA4: the roster step completes the first time an agent exists
        const team = await getTeamMeta(doc, teamId);
        await ga4(doc, teamId, team, "onboarding_step_completed", { step_name: "agents_ready", attempt_no: 1, onboarding_version: ONBOARDING_VERSION }, "agents_ready");
        await recomputeAndEmitActivation(doc, teamId);
      }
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
      if (after.length > 0) { // GA4: roster step (dedup key makes a re-import a no-op)
        await ga4(doc, teamId, team, "onboarding_step_completed", { step_name: "agents_ready", attempt_no: 1, onboarding_version: ONBOARDING_VERSION }, "agents_ready");
        await recomputeAndEmitActivation(doc, teamId);
      }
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

    // ── A2P 10DLC business texting registration (brokers) ──────────────────
    // GET: current registration (EIN masked once filed) + prefill + whether our
    // side is configured (ISV primary profile SID present in the Twilio secret).
    if (route === "GET /v1/team/registration") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const [team, item] = await Promise.all([getTeamMeta(doc, teamId), getRegistration(doc, teamId)]);
      if (!team) return json(404, { error: "team not found" });
      let configured = false;
      if (team.simulated === true) configured = true; // simulated tenants register without Trust Hub (see POST)
      else { try { configured = missingSecretKeys(await getTwilioSecret()).length === 0; } catch { configured = false; } }
      return json(200, { registration: publicRegistration(item, { team }), prefill: prefillFromTeam(team, claims), configured, twilio_number: team.twilio_number ?? null, simulated: team.simulated === true });
    }

    // POST {action:"save"|"submit", fields}. save = draft (partial validation).
    // submit = full validation, signature recorded, secondary customer profile
    // filed with Twilio synchronously; the poller carries it from there.
    if (route === "POST /v1/team/registration") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      let body; try { body = JSON.parse(event.body ?? "{}"); } catch { return json(400, { error: "invalid JSON" }); }
      const action = body.action ?? "submit";
      if (action !== "save" && action !== "submit") return json(400, { error: "action must be save or submit" });
      const [team, previous] = await Promise.all([getTeamMeta(doc, teamId), getRegistration(doc, teamId)]);
      if (!team) return json(404, { error: "team not found" });
      if (previous?.status === REG_STATUS.IN_REVIEW) return json(409, { error: "in_review", registration: publicRegistration(previous, { team }) });
      if (previous?.status === REG_STATUS.LIVE)      return json(409, { error: "live", registration: publicRegistration(previous, { team }) });
      const now = Date.now();

      if (action === "save") {
        const v = validateRegistrationForm(body.fields, { partial: true });
        if (!v.ok) return json(400, { error: v.error, field: v.field });
        const item = draftItem({ teamId, fields: v.fields, previous, nowMs: now });
        await putRegistration(doc, item);
        return json(200, { registration: publicRegistration(item, { team }) });
      }

      const v = validateRegistrationForm(body.fields);
      if (!v.ok) return json(400, { error: v.error, field: v.field });

      // Simulated tenants (dev simulator / Playwright E2E): no Trust Hub, no
      // carrier filing, no number purchase. The registration is validated and
      // recorded exactly like a real one, then goes live at once with simulated
      // identifiers, so the activation path (a2p_status, messaging_service_sid,
      // twilio_number) is exercised end to end with zero provider side effects.
      // sms_provider.mjs routes a simulated tenant's sends to SIMSMS regardless.
      if (team.simulated === true) {
        const signature = { name: v.fields.signature_name, ip: event.requestContext?.http?.sourceIp ?? null, userAgent: event.headers?.["user-agent"] ?? event.headers?.["User-Agent"] ?? null };
        const tail = String(teamId).slice(-8);
        const simIds = { customer_profile_sid: `BUsim${tail}`, brand_sid: `BNsim${tail}`, campaign_sid: `QEsim${tail}`, messaging_service_sid: `MGsim${tail}` };
        let item = submittedItem({ teamId, fields: v.fields, previous, nowMs: now, signature });
        item = applyTransition(item, { type: "stage", stage: REG_STAGE.BRAND,    twilio: simIds, detail: "simulated: brand filed" }, now);
        item = applyTransition(item, { type: "stage", stage: REG_STAGE.CAMPAIGN, twilio: simIds, detail: "simulated: campaign verified" }, now);
        item = applyTransition(item, { type: "live" }, now);
        await putRegistration(doc, item);
        const number = team.twilio_number || "+15005550100"; // NANP fictional block (simulator convention)
        await doc.send(new UpdateCommand({
          TableName: process.env.TABLE_NAME, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
          UpdateExpression: "SET messaging_service_sid = :m, a2p_status = :l, twilio_number = :n, updated_at = :t",
          ConditionExpression: "attribute_exists(PK) AND simulated = :sim",
          ExpressionAttributeValues: { ":m": simIds.messaging_service_sid, ":l": REG_STATUS.LIVE, ":n": number, ":t": now, ":sim": true },
        }));
        regLog({ event: "A2P_REGISTRATION_SIMULATED", teamId });
        await startTrialOnLive(doc, teamId, team); // simulated approval starts the trial exactly like a real one
        return json(200, { registration: publicRegistration(item, { team: { ...team, a2p_status: REG_STATUS.LIVE } }), simulated: true });
      }

      const secret = await getTwilioSecret();
      const missing = missingSecretKeys(secret);
      if (missing.length) {
        regLog({ level: "ERROR", event: "A2P_SUBMIT_NOT_CONFIGURED", teamId, missing });
        return json(503, { error: "registration_not_configured", hint: "our Twilio ISV profile is not configured in this environment yet" });
      }
      const signature = { name: v.fields.signature_name, ip: event.requestContext?.http?.sourceIp ?? null, userAgent: event.headers?.["user-agent"] ?? event.headers?.["User-Agent"] ?? null };
      let item = submittedItem({ teamId, fields: v.fields, previous, nowMs: now, signature });
      await putRegistration(doc, item); // signature + in_review persisted BEFORE any Twilio call
      const client = twilioClientFor(secret);
      const notifyEmail = secret.notification_email || process.env.SES_FROM_ADDRESS || "support@appointmentturn.com";
      try {
        const policies = await policySidsFor(client, secret);
        const ids = await fileSecondaryProfile({ client, secret, policySid: policies.secondary_profile, teamId, fields: v.fields, notifyEmail, ids: item.twilio, log: regLog });
        item = applyTransition(item, { type: "wait", twilio: ids }, Date.now());
        await putRegistration(doc, item);
        regLog({ event: "A2P_REGISTRATION_SUBMITTED", teamId, resubmit: Boolean(previous?.submit_count) });
        await extendTrialOnSubmit(doc, teamId, team); // nobody is charged while the carriers review (billing_trial.mjs)
        // GA4: the provider accepted a real submission (not the button click); one event per attempt.
        await ga4(doc, teamId, team, "registration_submitted", { registration_attempt: Number(item.submit_count) || 1, registration_type: v.fields.business_type }, `attempt#${Number(item.submit_count) || 1}`);
        return json(200, { registration: publicRegistration(item, { team }) });
      } catch (err) {
        const c = classifyTwilioError(err);
        // Whatever Twilio already created is kept on the item: a retry resumes, never duplicates.
        item = applyTransition(item, { type: "error", ...c, twilio: err.ids ?? {} }, Date.now());
        await putRegistration(doc, item);
        regLog({ level: "ERROR", event: "A2P_SUBMIT_FAILED", teamId, ...c });
        return json(502, { error: "twilio_error", message: c.transient ? "Twilio did not respond; nothing was lost, try again in a minute." : c.message, registration: publicRegistration(item, { team }) });
      }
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

    // ── Broker: FUB intake allowlist — which lead sources / tags the AI may text ──
    // Default-deny lives in fub_lead_worker/gate.mjs: until at least one source or
    // tag is listed, NO Follow Up Boss lead is enrolled (no_rules_configured). This
    // is the self-serve twin of tooling_test_scripts/set_intake_rules.mjs: same pure
    // helpers, same conditional UpdateItem, same audit entry (actor = the broker).
    if (route === "GET /v1/config/fub-intake") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      const team = await getTeamMeta(doc, teamId);
      if (!team) return json(404, { error: "team not found" });
      const rules = currentRules(team);
      return json(200, { ...rules, configured: rules.sources.length + rules.tags.length > 0, audit_entries: Array.isArray(team.fub_intake_audit) ? team.fub_intake_audit.length : 0 });
    }
    if (route === "PUT /v1/config/fub-intake") {
      if (role !== "broker") return json(403, { error: "brokers only" });
      let body;
      try { body = JSON.parse(event.body ?? "{}"); } catch { return json(400, { error: "invalid JSON" }); }
      const team = await getTeamMeta(doc, teamId);
      if (!team) return json(404, { error: "team not found" });
      const before = currentRules(team);
      const v = validateIntakeRules({ sources: body.sources ?? before.sources, tags: body.tags ?? before.tags });
      if (!v.ok) return json(400, { error: "invalid_rules", details: v.errors });
      const after = v.rules;
      if (!diffRules(before, after).changed) return json(200, { ...after, changed: false });
      const audit = intakeAuditEntry({ actor: email || sub, environment: process.env.ENVIRONMENT ?? "unknown", teamId, reason: String(body.reason || "dashboard").slice(0, 300), before, after, tool: "dashboard" });
      const res = await doc.send(new UpdateCommand(intakeRulesUpdateParams({ tableName: process.env.TABLE_NAME, teamId, rules: after, audit })));
      if (!readbackMatches(res.Attributes ?? {}, after)) return json(502, { error: "readback_mismatch" });
      console.log(JSON.stringify({ level: "INFO", event: "FUB_INTAKE_RULES_UPDATED", teamId, sources: after.sources.length, tags: after.tags.length, ts: Date.now() }));
      // GA4: sources step completes when the allowlist goes from empty to non-empty (once).
      if (before.sources.length + before.tags.length === 0 && after.sources.length + after.tags.length > 0) {
        await ga4(doc, teamId, team, "onboarding_step_completed", { step_name: "sources_configured", attempt_no: (Array.isArray(team.fub_intake_audit) ? team.fub_intake_audit.length : 0) + 1, onboarding_version: ONBOARDING_VERSION }, "sources_configured");
        await recomputeAndEmitActivation(doc, teamId);
      }
      return json(200, { ...after, changed: true });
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
