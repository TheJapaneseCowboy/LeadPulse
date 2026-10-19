/**
 * crm_sync Lambda handler on the fakes (T3, 2026-10-19): the qualification
 * write-back skips a tenant with no Follow Up Boss credential instead of
 * throwing on every attempt (the text-timeline mirror had this guard; the
 * qualification path did not). A connected tenant still posts the event.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, rows } from "./_helpers/fake_aws_sdk.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME        = "leadpulse-test-master";
process.env.SECRET_CRM_FUB    = "leadpulse/test/crm/fub";
process.env.SECRET_CRM_SIERRA = "leadpulse/test/crm/sierra";

const { handler } = await import("../lambda_src/crm_sync/index.mjs");
const TABLE = process.env.TABLE_NAME;
const TEAM  = "TEAM-crm0001";
const PHONE = "+15125550188";
const lead  = { lead_id: `LEAD#${PHONE}`, phone: PHONE, name: "Dana Lead", source: "zillow" };
const QUAL  = 'QUALIFICATION_COMPLETE: {"timeline":"30 days","price_range":"$400k","pre_approved":true,"living_situation":"renting","motivation":"family","is_hot":true,"next_step":"showing"}';

const net = { calls: [] };
globalThis.fetch = async (url, init = {}) => {
  net.calls.push({ url: String(url), body: init.body ?? null });
  if (String(url).includes("followupboss.com/v1/events")) return { ok: true, status: 200, json: async () => ({ id: 1, person: { id: 9000001 } }), text: async () => "" };
  throw new Error(`unexpected fetch ${url}`);
};
let logs = [];
const quiet = async (fn) => { const l = mock.method(console, "log", (s) => { try { logs.push(JSON.parse(s)); } catch {} }); try { return await fn(); } finally { l.mock.restore(); } };
function setup(teamOver = {}) {
  resetFake(); net.calls = []; logs = [];
  fake.secrets.set(process.env.SECRET_CRM_FUB, { system_name: "AppointmentTurn", system_key: "sys", oauth_client_id: "cid", oauth_client_secret: "cs" });
  fake.secrets.set(process.env.SECRET_CRM_SIERRA, {});
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, crm_type: "follow_up_boss", ...teamOver });
}
const syncLog = () => rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#CRMSYNC` && !String(r.SK).startsWith("KEY#"));
const marker  = () => rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#CRMSYNC` && String(r.SK).startsWith("KEY#"));

test("tenant never connected FUB: no HTTP call, no retry, sync log says skipped_not_connected, marker not 'synced'", async () => {
  setup();
  await quiet(() => handler({ teamId: TEAM, lead, qualification: QUAL, transcript: [] }));
  assert.equal(net.calls.length, 0);
  assert.ok(logs.some((l) => l.event === "CRM_SYNC_SKIP_NOT_CONNECTED"));
  assert.ok(!logs.some((l) => l.event === "CRM_SYNC_RETRY" || l.event === "CRM_SYNC_FAIL"));
  assert.equal(syncLog().length, 1); assert.equal(syncLog()[0].status, "skipped_not_connected");
  assert.equal(marker().length, 1); assert.equal(String(marker()[0].status).startsWith("synced"), false, "a later re-sync after connecting must not be treated as a duplicate");
});
test("OAuth tenant: one POST /v1/events, status synced, idempotency marker written", async () => {
  setup({ fub_oauth_credentials: { access_token: "at", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 3600 } });
  await quiet(() => handler({ teamId: TEAM, lead, qualification: QUAL, transcript: [{ role: "user", content: "hi" }] }));
  assert.equal(net.calls.length, 1); assert.match(net.calls[0].url, /followupboss\.com\/v1\/events$/);
  const body = JSON.parse(net.calls[0].body);
  assert.ok(body.tags.includes("hot")); assert.equal(body.person.phones[0].value, PHONE);
  assert.equal(syncLog()[0].status, "synced"); assert.equal(marker()[0].status, "synced");
});
test("OAuth tenant whose token was removed (disconnected): skipped, not thrown", async () => {
  setup({ fub_oauth_credentials: { refresh_token: "rt" } });
  await quiet(() => handler({ teamId: TEAM, lead, qualification: QUAL, transcript: [] }));
  assert.equal(net.calls.length, 0); assert.equal(syncLog()[0].status, "skipped_not_connected");
});
test("simulated tenant: counts as connected, the event lands in the SIM timeline, nothing leaves", async () => {
  setup({ simulated: true });
  await quiet(() => handler({ teamId: TEAM, lead, qualification: QUAL, transcript: [] }));
  assert.equal(net.calls.length, 0);
  assert.equal(syncLog()[0].status, "synced");
  assert.ok(rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#SIM`).length >= 1, "SIM timeline row written");
});
test("missing teamId / unknown team fail closed", async () => {
  setup();
  await assert.rejects(() => quiet(() => handler({ lead, qualification: QUAL })), /No teamId/);
  await assert.rejects(() => quiet(() => handler({ teamId: "TEAM-nope", lead, qualification: QUAL })), /Team not found/);
  assert.equal(net.calls.length, 0);
});
