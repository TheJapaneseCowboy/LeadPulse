/**
 * Nurture Lambda handler on the fakes (T2, 2026-10-19): a drip is never sent
 * to a lead a human agent has taken over in Follow Up Boss (TEAM#<id>#PAUSE
 * row). The sweep has no producer yet (nothing writes NURTURE items), so this
 * is the guard that must already hold when one appears. The pause row is read
 * with a key-equality Query because the role has no GetItem.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME    = "leadpulse-test-master";
process.env.SECRET_TWILIO = "leadpulse/test/twilio";
process.env.API_BASE_URL  = "https://api.test.invalid";

const { handler } = await import("../lambda_src/nurture/index.mjs");
const TABLE  = process.env.TABLE_NAME;
const TEAM   = "TEAM-nurt0001";
const PHONE  = "+15125550155";              // area 512 → first digit 5 → UTC-6 in the sweep's map
const NUMBER = "+15125550100";
const NOW_MS = Date.parse("2026-10-19T16:00:00Z"); // 10:00 local for that offset — inside 8am–8pm

function setup() {
  resetFake(); resetTwilio();
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" });
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: NUMBER });
  seed(TABLE, { PK: `TEAM#${TEAM}#NURTURE`, SK: `${PHONE}#1`, team_id: TEAM, phone: PHONE, twilio_number: NUMBER, channel: "sms", message_template: "Still looking? Reply and I can help.", due_bucket: "DUE", due_at: "2026-10-19T15:00:00.000Z", status: "DUE", sequence_step: 1, opted_in: true });
}
const item = () => getRow(TABLE, `TEAM#${TEAM}#NURTURE`, `${PHONE}#1`);
async function run() {
  mock.timers.enable({ apis: ["Date"], now: NOW_MS });
  const q = mock.method(console, "log", () => {});
  try { return await handler(); }
  finally { run.logs = q.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return {}; } }); q.mock.restore(); mock.timers.reset(); }
}

test("no pause: the due drip is sent from the tenant number and marked SENT", async () => {
  setup();
  const r = await run();
  assert.equal(r.sent, 1, JSON.stringify(r));
  assert.equal(twilioFake.sent.length, 1); assert.equal(twilioFake.sent[0].to, PHONE); assert.equal(twilioFake.sent[0].from, NUMBER);
  assert.equal(item().status, "SENT"); // (sequence_step arithmetic is outside the fake's SET grammar)
});
test("human takeover pause on the lead: nothing sent, item left DUE for the next sweep, skip logged", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: PHONE, reason: "human_text" });
  const r = await run();
  assert.deepEqual([r.sent, r.skipped, r.failed], [0, 1, 0]);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(item().status, "DUE"); assert.equal(item().sequence_step, 1);
  assert.ok(run.logs.some((l) => l.event === "NURTURE_SKIP_PAUSED" && l.teamId === TEAM));
});
test("pause lifted (row deleted): the next sweep sends", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: PHONE, reason: "human_text" });
  assert.equal((await run()).sent, 0);
  fake.tables.get(TABLE).delete(`TEAM#${TEAM}#PAUSE\u0000${PHONE}`);
  assert.equal((await run()).sent, 1);
});
test("a pause on a different lead does not block this one", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: "+15125550000", reason: "human_text" });
  assert.equal((await run()).sent, 1);
});
test("DynamoDB fails the pause read: fail closed — nothing sent, item marked FAILED, counted as failed", async () => {
  setup();
  fake.failNext = { command: "QueryCommand", when: (i) => String(i.ExpressionAttributeValues?.[":pk"] ?? "").endsWith("#PAUSE") };
  const r = await run();
  assert.deepEqual([r.sent, r.failed], [0, 1]);
  assert.equal(twilioFake.sent.length, 0); assert.equal(item().status, "FAILED");
});
test("opted-out drip is still skipped before any pause read", async () => {
  setup();
  seed(TABLE, { ...item(), opted_in: false });
  const r = await run();
  assert.equal(r.skipped, 1); assert.equal(twilioFake.sent.length, 0);
});
