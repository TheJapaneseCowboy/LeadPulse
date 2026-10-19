/**
 * Missed-call Lambda handler on the fakes (T2, 2026-10-19): a caller whose
 * lead a human agent has taken over in Follow Up Boss (TEAM#<id>#PAUSE row)
 * gets the voice greeting but no automated text-back, no consent record and
 * no new rows. An ordinary missed call is texted back as before.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, rows } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";
import { computeTwilioSignature } from "../lambda_src/missed_call/signature.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME    = "leadpulse-test-master";
process.env.CONSENT_TABLE = "leadpulse-test-consent";
process.env.SECRET_TWILIO = "leadpulse/test/twilio";
process.env.API_BASE_URL  = "https://api.test.invalid";

const { handler } = await import("../lambda_src/missed_call/index.mjs");
const TABLE  = process.env.TABLE_NAME;
const TEAM   = "TEAM-call0001";
const CALLER = "+12125550123";               // Eastern
const NUMBER = "+15125550100";
const TOKEN  = "auth-token-test";
const DOMAIN = "api.test.invalid";
const PATH   = "/v1/webhook/twilio/voice";
const NOW_MS = Date.UTC(2026, 9, 19, 15, 0, 0); // 11:00 ET — open window

function setup() {
  resetFake(); resetTwilio();
  fake.secrets.set(process.env.SECRET_TWILIO, { authToken: TOKEN, accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" });
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: NUMBER, brokerage_name: "Test Realty" });
}
function voiceEvent(callSid) {
  const params = { CallSid: callSid, From: CALLER, To: NUMBER, CallStatus: "ringing", Direction: "inbound" };
  const url = `https://${DOMAIN}${PATH}`;
  return {
    headers: { "x-twilio-signature": computeTwilioSignature(TOKEN, url, params) },
    requestContext: { domainName: DOMAIN }, rawPath: PATH,
    body: new URLSearchParams(params).toString(), isBase64Encoded: false,
  };
}
async function run(ev) {
  mock.timers.enable({ apis: ["Date"], now: NOW_MS });
  const q = mock.method(console, "log", () => {});
  try { return await handler(ev); }
  finally { run.logs = q.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return {}; } }); q.mock.restore(); mock.timers.reset(); }
}
const consentRows = () => rows(process.env.CONSENT_TABLE);
const leadRow = () => rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#LEAD`);

test("ordinary missed call: greeting TwiML, text-back sent, lead + consent + conversation turn written", async () => {
  setup();
  const r = await run(voiceEvent("CA0001"));
  assert.equal(r.statusCode, 200); assert.match(r.body, /<Say/);
  assert.equal(twilioFake.sent.length, 1); assert.equal(twilioFake.sent[0].to, CALLER);
  assert.equal(leadRow().length, 1); assert.equal(consentRows().length, 1);
  assert.ok(run.logs.some((l) => l.event === "MISSED_CALL_SMS_SENT"));
});
test("caller taken over by a human in FUB: greeting still plays, NO text-back, no consent record, no lead row, pause logged", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: CALLER, reason: "human_text" });
  const r = await run(voiceEvent("CA0002"));
  assert.equal(r.statusCode, 200); assert.match(r.body, /<Say/);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(leadRow().length, 0); assert.equal(consentRows().length, 0);
  assert.equal(rows(TABLE, (r) => r.PK === "SYS#OUTBOX").length, 0, "not deferred either");
  assert.ok(run.logs.some((l) => l.event === "MISSED_CALL_SUPPRESSED_PAUSED"));
  assert.ok(!run.logs.some((l) => l.event === "MISSED_CALL_SUPPRESSED_OPTOUT"));
});
test("opted-out caller: still the opt-out log, not the pause one, even when both rows exist", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#OPTOUT`, SK: CALLER, at: NOW_MS });
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: CALLER, reason: "human_text" });
  await run(voiceEvent("CA0003"));
  assert.equal(twilioFake.sent.length, 0);
  assert.ok(run.logs.some((l) => l.event === "MISSED_CALL_SUPPRESSED_OPTOUT"));
});
test("pause lifted: the next missed call from the same caller is texted back", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: CALLER, reason: "human_text" });
  await run(voiceEvent("CA0004"));
  assert.equal(twilioFake.sent.length, 0);
  fake.tables.get(TABLE).delete(`TEAM#${TEAM}#PAUSE\u0000${CALLER}`);
  await run(voiceEvent("CA0005"));
  assert.equal(twilioFake.sent.length, 1);
});
test("DynamoDB fails the pause read: 500, CallSid marker released for Twilio's retry, nothing texted", async () => {
  setup();
  fake.failNext = { command: "GetCommand", when: (i) => String(i.Key?.PK ?? "").endsWith("#PAUSE") };
  const r = await run(voiceEvent("CA0006"));
  assert.equal(r.statusCode, 500);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(rows(TABLE, (x) => x.PK === "MISSEDCALL#CA0006").length, 0, "marker released");
});
test("bad signature: rejected before any read", async () => {
  setup();
  const ev = voiceEvent("CA0007"); ev.headers["x-twilio-signature"] = "nope";
  const r = await run(ev);
  assert.equal(r.statusCode, 403); assert.equal(twilioFake.sent.length, 0);
});
