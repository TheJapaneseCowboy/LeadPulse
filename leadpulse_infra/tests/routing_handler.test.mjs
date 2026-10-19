/**
 * Routing Lambda handler on the fakes (T3, 2026-10-19): the qualification the
 * AI extracted is stored on the LEAD row, and an agent is paged only when the
 * lead is hot. Pure decisions are in handoff.test.mjs; this runs the real
 * routing/index.mjs end to end: team METADATA, roster, LEAD row, claim SMS
 * (Twilio fake), escalation timer (SQS fake).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME           = "leadpulse-test-master";
process.env.SECRET_TWILIO        = "leadpulse/test/twilio";
process.env.SECRET_JWT           = "leadpulse/test/jwt";
process.env.ESCALATION_QUEUE_URL = "https://sqs.test.invalid/escalation";
process.env.APP_BASE_URL         = "https://app.test.invalid";
process.env.API_BASE_URL         = "https://api.test.invalid";

const { handler } = await import("../lambda_src/routing/index.mjs");
const TABLE = process.env.TABLE_NAME;
const TEAM  = "TEAM-route0001";
const PHONE = "+15125550199";
const LEAD_ID = `LEAD#${PHONE}`;
const AGENT_PHONE = "+15125550142";

const lead = { lead_id: LEAD_ID, phone: PHONE, name: "Dana Lead", property_address: "12 Oak St", source: "zillow" };
const q = (o) => `Great, thanks!\nQUALIFICATION_COMPLETE: ${JSON.stringify(o)}`;
const HOT  = q({ timeline: "30 days", price_range: "$400k-$450k", pre_approved: true, living_situation: "renting", motivation: "growing family", is_hot: true, next_step: "wants a showing Saturday" });
const COLD = q({ timeline: "12+ months", price_range: "unknown", pre_approved: false, living_situation: "owns", motivation: "just browsing", is_hot: false, next_step: "unknown" });

let logs = [];
function setup({ agents = 1 } = {}) {
  resetFake(); resetTwilio(); logs = [];
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" });
  fake.secrets.set(process.env.SECRET_JWT, { private_key: "jwt-test-secret" });
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100", broker_phone: "+15125550177", broker_name: "Pat Broker" });
  for (let i = 0; i < agents; i++) seed(TABLE, { PK: `TEAM#${TEAM}`, SK: `AGENT#a${i}`, agent_id: `a${i}`, name: `Agent ${i}`, phone_number: AGENT_PHONE, status: "ACTIVE", lpp_score: 5 });
  seed(TABLE, { PK: `TEAM#${TEAM}#LEAD`, SK: LEAD_ID, lead_id: LEAD_ID, team_id: TEAM, phone: PHONE, name: "Dana Lead", routing_status: "PENDING", created_at: new Date().toISOString() });
}
const quiet = async (fn) => {
  const l = mock.method(console, "log", (s) => { try { logs.push(JSON.parse(s)); } catch {} });
  try { return await fn(); } finally { l.mock.restore(); }
};
const run = (aiText, over = {}) => quiet(() => handler({ teamId: TEAM, lead, lead_id: LEAD_ID, ...(aiText === undefined ? {} : { aiText }), ...over }));
const leadRow = () => getRow(TABLE, `TEAM#${TEAM}#LEAD`, LEAD_ID);
const paged = () => twilioFake.sent.length;

test("hot lead: qualification stored on the LEAD row, one claim SMS with the next step, one escalation timer", async () => {
  setup();
  const r = await run(HOT);
  assert.equal(r.ok, true); assert.equal(r.dispatched, "AGENT#a0");
  const row = leadRow();
  assert.deepEqual(row.qualification, { timeline: "30 days", price_range: "$400k-$450k", pre_approved: true, living_situation: "renting", motivation: "growing family", is_hot: true, next_step: "wants a showing Saturday" });
  assert.equal(row.is_hot, true); assert.ok(Date.parse(row.qualified_at) > 0); assert.equal(row.qualification_count, 1);
  assert.ok(Number.isFinite(row.routing_dispatched_at), "dispatch guard claimed");
  assert.equal(paged(), 1); assert.equal(twilioFake.sent[0].to, AGENT_PHONE);
  assert.match(twilioFake.sent[0].body, /Asked for: wants a showing Saturday\./);
  assert.equal(fake.sqs.length, 1); assert.equal(fake.sqs[0].body.leadId, LEAD_ID);
});
test("explicitly not hot: qualification stored, NO agent paged, no timer, no dispatch marker; a later hot turn pages", async () => {
  setup();
  const r = await run(COLD);
  assert.deepEqual(r, { ok: true, skipped: "not_hot" });
  const row = leadRow();
  assert.equal(row.is_hot, false); assert.equal(row.qualification.timeline, "12+ months"); assert.equal(row.qualification_count, 1);
  assert.equal(row.routing_dispatched_at, undefined, "the guard must not be claimed by a held lead");
  assert.equal(paged(), 0); assert.equal(fake.sqs.length, 0);
  assert.ok(logs.some((l) => l.event === "ROUTING_SKIP_NOT_HOT" && l.reason === "not_hot"));
  // the lead comes back two days later and asks for a call
  const r2 = await run(q({ timeline: "unknown", price_range: "unknown", pre_approved: "unknown", living_situation: "unknown", motivation: "unknown", is_hot: true, next_step: "call me today" }));
  assert.equal(r2.dispatched, "AGENT#a0");
  const row2 = leadRow();
  assert.equal(row2.is_hot, true); assert.equal(row2.qualification.next_step, "call me today"); assert.equal(row2.qualification_count, 2);
  assert.equal(paged(), 1);
});
test("is_hot false but an explicit next step: paged (the request wins over the flag)", async () => {
  setup();
  const r = await run(q({ timeline: "unknown", is_hot: false, next_step: "wants to see it tomorrow" }));
  assert.equal(r.dispatched, "AGENT#a0"); assert.equal(paged(), 1);
  assert.equal(leadRow().is_hot, false, "the stored flag is what the model said; the gate reason is explicit_request");
});
test("legacy 5-point payload without is_hot: paged as before, qualification stored with is_hot null", async () => {
  setup();
  const r = await run(q({ timeline: "60 days", price_range: "$300k", pre_approved: false, living_situation: "renting", motivation: "relocating" }));
  assert.equal(r.dispatched, "AGENT#a0"); assert.equal(paged(), 1);
  const row = leadRow();
  assert.equal(row.is_hot, null); assert.equal(row.qualification.motivation, "relocating"); assert.equal(row.qualification.is_hot, undefined);
});
test("unparseable marker: paged (fail toward the agent), nothing stored, warning logged", async () => {
  setup();
  const r = await run("QUALIFICATION_COMPLETE: {this is not json");
  assert.equal(r.dispatched, "AGENT#a0"); assert.equal(paged(), 1);
  assert.equal(leadRow().qualification, undefined); assert.equal(leadRow().is_hot, undefined);
  assert.ok(logs.some((l) => l.event === "ROUTING_QUAL_UNPARSEABLE"));
});
test("no aiText at all (legacy caller): paged, no qualification write, no unparseable warning", async () => {
  setup();
  const r = await run(undefined);
  assert.equal(r.dispatched, "AGENT#a0"); assert.equal(paged(), 1);
  assert.equal(leadRow().qualification, undefined);
  assert.ok(!logs.some((l) => l.event === "ROUTING_QUAL_UNPARSEABLE"));
});
test("DynamoDB fails the qualification write: logged, the hot lead is still paged", async () => {
  setup();
  fake.failNext = { command: "UpdateCommand", when: (i) => /qualification = :q/.test(i.UpdateExpression) };
  const r = await run(HOT);
  assert.equal(r.dispatched, "AGENT#a0"); assert.equal(paged(), 1);
  assert.equal(leadRow().qualification, undefined);
  assert.ok(logs.some((l) => l.event === "ROUTING_QUAL_PERSIST_FAIL"));
});
test("LEAD row missing: no row minted, qualification write refused, dispatch guard skips, nobody paged", async () => {
  setup();
  const r = await run(HOT, { lead_id: "LEAD#+15125550000", lead: { ...lead, phone: "+15125550000", lead_id: "LEAD#+15125550000" } });
  assert.deepEqual(r, { ok: true, skipped: "already_dispatched" });
  assert.equal(getRow(TABLE, `TEAM#${TEAM}#LEAD`, "LEAD#+15125550000"), null, "attribute_exists(PK) must hold");
  assert.equal(paged(), 0);
  assert.ok(logs.some((l) => l.event === "ROUTING_QUAL_LEAD_MISSING"));
});
test("chatty hot lead repeating QUALIFICATION_COMPLETE: paged once (guard), qualification refreshed each time", async () => {
  setup();
  await run(HOT);
  const r2 = await run(q({ timeline: "2 weeks", is_hot: true, next_step: "showing Sunday" }));
  assert.deepEqual(r2, { ok: true, skipped: "already_dispatched" });
  assert.equal(paged(), 1);
  const row = leadRow();
  assert.equal(row.qualification.timeline, "2 weeks"); assert.equal(row.qualification_count, 2);
});
test("payload junk is dropped and long values capped before the write (no unknown keys reach the row)", async () => {
  setup();
  const r = await run(q({ timeline: "x".repeat(1000), is_hot: "yes", next_step: "   ", evil: "ignored", pre_approved: { nested: true } }));
  assert.equal(r.dispatched, "AGENT#a0");
  const row = leadRow();
  assert.equal(row.qualification.timeline.length, 300); assert.equal(row.qualification.evil, undefined); assert.equal(row.qualification.pre_approved, undefined);
  assert.equal(row.qualification.next_step, undefined); assert.equal(row.is_hot, true);
});
test("solo tenant (empty roster) held when not hot, broker paged when hot", async () => {
  setup({ agents: 0 });
  assert.deepEqual(await run(COLD), { ok: true, skipped: "not_hot" });
  assert.equal(paged(), 0);
  const r = await run(HOT);
  assert.equal(r.solo, true); assert.equal(paged(), 1); assert.equal(twilioFake.sent[0].to, "+15125550177");
});
test("missing teamId fails closed before any write", async () => {
  setup();
  await assert.rejects(() => quiet(() => handler({ lead, aiText: HOT })), /No teamId/);
  assert.equal(leadRow().qualification, undefined); assert.equal(paged(), 0);
});
