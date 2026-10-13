/**
 * Pilot path — subscription-state table and FUB enrollment at handler level.
 *
 * Part 1 derives, from the REAL gate functions each Lambda imports, whether a
 * tenant in a given stored state may (a) enroll a FUB lead
 * (fub_lead_worker/intake_rules.mjs isTenantActive), (b) accept an inbound
 * reply / web lead (ingest/security.mjs replyGate, ingest/index.mjs:162 uses
 * the same `=== "active"` test) and (c) reach a carrier
 * (sms_provider.mjs smsRoute, byte-identical in every sending Lambda). The
 * table in the test body is the one the CTO evidence report quotes.
 *
 * Part 2 runs the REAL lambda_src/fub_lead_worker/index.mjs against the
 * in-memory fakes with a scripted FUB API: enrollment, allowlist denial,
 * inactive tenant, redelivery dedup, FUB fetch failure (retried, no partial
 * write) and a tenant-state read failure (retried).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow, rows } from "./_helpers/fake_aws_sdk.mjs";
import { isTenantActive } from "../lambda_src/fub_lead_worker/intake_rules.mjs";
import { replyGate } from "../lambda_src/ingest/security.mjs";
import { smsRoute, pauseReason, ALLOWED_SUBSCRIPTION_STATES } from "../lambda_src/ai/sms_provider.mjs";
import { statusFromStripeObject } from "../lambda_src/stripe_webhook/verify.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.CONSENT_TABLE  = "leadpulse-test-consent";
process.env.LEAD_QUEUE_URL = "https://sqs.test.invalid/lead-queue";
process.env.SECRET_CRM_FUB = "leadpulse/test/crm/fub";

const { handler } = await import("../lambda_src/fub_lead_worker/index.mjs");

const TABLE = process.env.TABLE_NAME;
const TEAM  = "TEAM-cccccccccccccccccccccccc";

// ── Part 1: the state table ───────────────────────────────────────────────────
// stored = what TEAM METADATA.subscription_status holds (or the flag set).
// Stripe column = which Stripe subscription.status values land there
// (stripe_webhook/verify.mjs statusFromStripeObject).
const STATE_TABLE = [
  // label                       stored value / flags                          intake  ingest  send
  ["active",                     { subscription_status: "active" },            true,   true,   "real"],
  ["trialing (stored as active)",{ subscription_status: "active" },            true,   true,   "real"],
  ["past_due",                   { subscription_status: "past_due" },          false,  false,  "paused"],
  ["canceled",                   { subscription_status: "canceled" },          false,  false,  "paused"],
  ["missing (no attribute)",     {},                                           false,  false,  "paused"],
  ["unknown value",              { subscription_status: "trialing" },          false,  false,  "paused"],
  ["registration pending",       { subscription_status: "active", a2p_status: "in_review" }, true, true, "paused"], // sender_not_approved: paid access, no lead texting until the carriers approve
  ["sending_paused",             { subscription_status: "active", sending_paused: true },   true, true, "paused"],
];

test("state table: intake, ingest and carrier send per stored subscription state", () => {
  assert.deepEqual([...ALLOWED_SUBSCRIPTION_STATES], ["active"], "one live state, in one place");
  for (const [label, team, intake, ingest, send] of STATE_TABLE) {
    const t = { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, twilio_number: "+15125550100", a2p_status: "live", messaging_service_sid: "MGteam", ...team };
    assert.equal(isTenantActive(t), intake, `${label}: FUB intake`);
    assert.equal(replyGate({ team: t, leadItem: { lead_id: "x" } }).allow, ingest, `${label}: ingest reply gate`);
    assert.equal(smsRoute({ team: t, to: "+15125550199" }), send, `${label}: carrier route`);
  }
  // Only sending_paused and the non-live states block at dispatch; the
  // registration state is not a gate anywhere (the number keeps sending on the
  // shared campaign during review — registration-build-2026-10-09.md).
  assert.equal(pauseReason({ subscription_status: "active", sending_paused: true }), "sending_paused");
  assert.equal(pauseReason({ subscription_status: "past_due" }), "subscription_inactive");
});

test("Stripe → stored vocabulary: which Stripe statuses are live", () => {
  assert.equal(statusFromStripeObject("trialing"), "active");
  assert.equal(statusFromStripeObject("active"), "active");
  for (const s of ["past_due", "unpaid", "paused"]) assert.equal(statusFromStripeObject(s), "past_due", s);
  for (const s of ["canceled", "incomplete_expired"]) assert.equal(statusFromStripeObject(s), "canceled", s);
  assert.equal(statusFromStripeObject("incomplete"), null);
});

// ── Part 2: fub_lead_worker handler ──────────────────────────────────────────
const NOW_S = 1_760_000_000;
let fubPeople = {};        // id → person | { status }
let fubCalls = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  fubCalls.push({ url: u, method: init?.method ?? "GET" });
  const m = u.match(/\/people\/(\d+)/);
  if (m) {
    const p = fubPeople[m[1]];
    if (!p) return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
    if (p.status) return { ok: false, status: p.status, text: async () => "upstream error", json: async () => ({}) };
    return { ok: true, status: 200, json: async () => p };
  }
  if (u.includes("/oauth/token")) return { ok: true, status: 200, json: async () => ({ access_token: "fresh", refresh_token: "r2", expires_in: 3600 }) };
  throw new Error(`unexpected fetch ${u}`);
};

function person(id, over = {}) {
  return { id, name: "Jane Buyer", source: "Zillow", tags: ["Inbound"], created: (NOW_S - 60) * 1000,
    phones: [{ value: "(512) 555-0142" }], emails: [{ value: "jane@example.com" }], ...over };
}
function seedTenant(over = {}) {
  seed(TABLE, {
    PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", twilio_number: "+15125550100", a2p_status: "live", messaging_service_sid: "MGteam",
    fub_auth_method: "oauth",
    fub_oauth_credentials: { access_token: "tok", refresh_token: "ref", expires_at: NOW_S + 86_400 },
    fub_connected_at: NOW_S - 3_600,
    fub_intake_sources: ["zillow"], fub_intake_tags: [],
    ...over,
  });
}
function setup(tenant) {
  resetFake(); fubPeople = {}; fubCalls = [];
  fake.secrets.set(process.env.SECRET_CRM_FUB, { oauth_client_id: "cid", oauth_client_secret: "csec", x_system: "AppointmentTurn", x_system_key: "k" });
  if (tenant !== null) seedTenant(tenant);
}
const event = (ids, ev = "peopleCreated") => ({ Records: ids.map((id) => ({ messageId: `m-${id}`, body: JSON.stringify({ teamId: TEAM, resourceIds: [id], event: ev }) })) });
async function run(ev) {
  mock.timers.enable({ apis: ["Date"], now: NOW_S * 1000 });
  const q = mock.method(console, "log", () => {}); const w = mock.method(console, "warn", () => {}); const e = mock.method(console, "error", () => {});
  try { return await handler(ev); }
  finally {
    run.lastLogs = [...q.mock.calls, ...w.mock.calls, ...e.mock.calls].map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: String(c.arguments[0]) }; } });
    q.mock.restore(); w.mock.restore(); e.mock.restore(); mock.timers.reset();
  }
}
const leadRow = () => getRow(TABLE, `TEAM#${TEAM}#LEAD`, "LEAD#+15125550142");

test("active tenant + allowlisted source: LEAD written, consent record written, lead queued once", async () => {
  setup({});
  fubPeople = { 101: person(101) };
  const out = await run(event([101]));
  assert.deepEqual(out, { batchItemFailures: [] });
  const lead = leadRow();
  assert.ok(lead, "canonical LEAD row");
  assert.equal(lead.routing_status, "PENDING"); assert.equal(lead.fub_person_id, "101"); assert.equal(lead.phone, "+15125550142");
  assert.equal(fake.sqs.length, 1); assert.equal(fake.sqs[0].body.team_id, TEAM); assert.equal(fake.sqs[0].body.lead_id, "LEAD#+15125550142");
  const consent = rows(process.env.CONSENT_TABLE);
  assert.equal(consent.length, 1); assert.equal(consent[0].consent_basis, "fub_inbound_inquiry");
  assert.equal(consent[0].intake_rule, "source:zillow", "which allowlist rule admitted the lead");
  assert.equal(consent[0].inbound_event_ref, "101", "the FUB person id is the proof reference");
  assert.equal(consent[0].provider_source, "Zillow");
  assert.equal(getRow(TABLE, `TEAM#${TEAM}`, "METADATA").leads_received_total, 1);
});

test("redelivery of the same FUB event enrolls nothing twice (dedup on the FUB person id)", async () => {
  setup({});
  fubPeople = { 101: person(101) };
  await run(event([101]));
  const out = await run(event([101]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(fake.sqs.length, 1);
  assert.equal(rows(process.env.CONSENT_TABLE).length, 1);
  assert.ok(run.lastLogs.some((l) => l.event === "FUB_LEAD_DEDUP_SKIP"));
});

test("no intake rules configured: the lead is skipped (default deny), nothing written, message acked", async () => {
  setup({ fub_intake_sources: [], fub_intake_tags: [] });
  fubPeople = { 102: person(102) };
  const out = await run(event([102]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0);
  assert.ok(run.lastLogs.some((l) => l.event === "FUB_LEAD_SKIPPED" && l.reason === "no_rules_configured"));
});

test("source not on the allowlist, excluded source, pre-connect contact, no phone: each skipped with its reason", async () => {
  const cases = [
    [person(1, { source: "Realtor.com" }),                         "not_allowlisted"],
    [person(2, { source: "CSV import" }),                          "excluded_source"],
    [person(3, { created: (NOW_S - 100_000) * 1000 }),             "pre_connect"],
    [person(4, { phones: [] }),                                    "no_phone"],
  ];
  for (const [p, reason] of cases) {
    setup({});
    fubPeople = { [p.id]: p };
    await run(event([p.id]));
    assert.equal(fake.sqs.length, 0, reason);
    assert.ok(run.lastLogs.some((l) => l.event === "FUB_LEAD_SKIPPED" && l.reason === reason), reason);
  }
});

for (const [label, tenant] of [["past_due", { subscription_status: "past_due" }], ["canceled", { subscription_status: "canceled" }], ["missing", { subscription_status: undefined }], ["unmapped 'trialing' string", { subscription_status: "trialing" }]]) {
  test(`tenant not live (${label}): nothing enrolled, acked not retried`, async () => {
    setup(tenant);
    fubPeople = { 103: person(103) };
    const out = await run(event([103]));
    assert.deepEqual(out, { batchItemFailures: [] });
    assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0);
    assert.ok(run.lastLogs.some((l) => l.event === "FUB_LEAD_TENANT_INACTIVE"));
  });
}

test("FUB API 5xx while fetching the person: record retried, no partial write", async () => {
  setup({});
  fubPeople = { 104: { status: 503 } };
  const out = await run(event([104]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "m-104" }] });
  assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0);
  assert.equal(rows(TABLE, (r) => r.PK.startsWith("FUBDEDUP#")).length, 0, "dedup marker not left behind");
});

test("expired OAuth token is refreshed server-to-server before the fetch; 401 refreshes once more", async () => {
  setup({ fub_oauth_credentials: { access_token: "old", refresh_token: "ref", expires_at: NOW_S - 10 } });
  fubPeople = { 105: person(105) };
  const out = await run(event([105]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.ok(fubCalls.some((c) => c.url.includes("/oauth/token")));
  assert.equal(getRow(TABLE, `TEAM#${TEAM}`, "METADATA").fub_oauth_credentials.access_token, "fresh");
  assert.equal(fake.sqs.length, 1);
});

test("tenant state cannot be read (DynamoDB error): record retried, nothing written", async () => {
  setup({});
  fubPeople = { 106: person(106) };
  fake.failNext = { command: "GetCommand", error: Object.assign(new Error("ServiceUnavailable"), { name: "ServiceUnavailable" }) };
  const out = await run(event([106]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "m-106" }] });
  assert.equal(fake.sqs.length, 0);
});

test("tenant row missing or not OAuth-connected: acked (a redelivery cannot fix it), nothing written", async () => {
  setup(null);
  fubPeople = { 107: person(107) };
  assert.deepEqual(await run(event([107])), { batchItemFailures: [] });
  setup({ fub_auth_method: "api_key", fub_oauth_credentials: undefined });
  assert.deepEqual(await run(event([107])), { batchItemFailures: [] });
  assert.equal(fake.sqs.length, 0);
});

test("one batch, mixed outcomes: a failing fetch does not block the healthy record", async () => {
  setup({});
  fubPeople = { 108: { status: 500 }, 109: person(109, { phones: [{ value: "5125550143" }] }) };
  const out = await run(event([108, 109]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "m-108" }] });
  assert.equal(fake.sqs.length, 1);
  assert.equal(fake.sqs[0].body.phone, "+15125550143");
});

// ── Sender approval: paid access is not permission to text ───────────────────
test("registration pending (a2p_status in_review): a new FUB lead is skipped as sender_not_approved — nothing written, nothing queued, acked", async () => {
  setup({ a2p_status: "in_review", messaging_service_sid: undefined });
  fubPeople = { 101: person(101) };
  const out = await run(event([101]));
  assert.deepEqual(out, { batchItemFailures: [] }, "acked: a redelivery cannot change the tenant's registration");
  assert.equal(leadRow(), null, "no LEAD row");
  assert.equal(fake.sqs.length, 0, "nothing queued for the AI");
  assert.equal(rows(process.env.CONSENT_TABLE).length, 0, "no consent record manufactured");
  assert.ok(run.lastLogs.some((l) => l.event === "FUB_LEAD_SKIPPED" && l.reason === "sender_not_approved" && l.a2p_status === "in_review"), "skip is logged with the reason");
});
test("registration live but number not attached (no messaging_service_sid): still skipped — a green registration row alone never activates", async () => {
  setup({ a2p_status: "live", messaging_service_sid: undefined });
  fubPeople = { 101: person(101) };
  await run(event([101]));
  assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0);
});
