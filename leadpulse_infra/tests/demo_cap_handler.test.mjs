/**
 * AI Lambda — public demo leads (handler level, same harness as
 * ai_handler_isolation.test.mjs): the 5-text cap, the closing line on the
 * fifth text, conversation rows expiring in 24 h, and the non-demo lead
 * untouched by the extra LEAD read.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow, rows } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME              = "leadpulse-test-master";
process.env.SECRET_ANTHROPIC        = "leadpulse/test/anthropic";
process.env.SECRET_TWILIO           = "leadpulse/test/twilio";
process.env.SECRET_RESEND           = "leadpulse/test/resend";
process.env.ANTHROPIC_MODEL_QUALIFY = "model-qualify";
process.env.ANTHROPIC_MODEL_COMPLEX = "model-complex";
process.env.API_BASE_URL            = "https://api.test.invalid";

const { handler } = await import("../lambda_src/ai/index.mjs");
const { DEMO_CLOSING, DEMO_TTL_S } = await import("../lambda_src/ai/demo_cap.mjs");

const TABLE  = process.env.TABLE_NAME;
const TEAM   = "TEAM-aaaaaaaaaaaaaaaaaaaaaaaa";
const NOW_MS = Date.parse("2026-10-12T16:00:00Z"); // 11:00 Central — inside the send window
const PHONE  = "+15127770142";
const REPLY  = "Thanks! Are you pre-approved yet?";

const calls = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes("api.anthropic.com")) {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ content: [{ type: "text", text: REPLY }] }) };
  }
  if (String(url).includes("resend")) return { ok: true, status: 200, json: async () => ({ id: "mail" }) };
  throw new Error(`unexpected fetch ${url}`);
};

function setup() {
  resetFake(); resetTwilio(); calls.length = 0;
  fake.secrets.set(process.env.SECRET_ANTHROPIC, { api_key: "sk-test" });
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam",
    twilio_number: "+15125550100", brokerage_name: "Test Realty", agent_name: "Alex", ai_persona_name: "Sarah", plan: "team", max_agents: 10 });
}
function seedLead(source) {
  seed(TABLE, { PK: `TEAM#${TEAM}#LEAD`, SK: `LEAD#${PHONE}`, lead_id: `LEAD#${PHONE}`, team_id: TEAM, phone: PHONE, name: "Jordan", source,
    property_address: "1189 Shadow Creek Blvd", price: "$489,000", routing_status: "PENDING", created_at: new Date(NOW_MS - 60_000).toISOString() });
}
function seedHistory(assistantTurns) {
  for (let i = 0; i < assistantTurns; i++) {
    const t = NOW_MS - 10_000 * (assistantTurns - i);
    seed(TABLE, { PK: `TEAM#${TEAM}#CONV`, SK: `${PHONE}#${t}`, role: "assistant", content: `turn ${i + 1}`, channel: "sms" });
    seed(TABLE, { PK: `TEAM#${TEAM}#CONV`, SK: `${PHONE}#${t + 1}`, role: "user", content: `answer ${i + 1}`, channel: "sms" });
  }
}
function replyEvent(text, id = "msg-1") {
  return { Records: [{ messageId: id, body: JSON.stringify({ team_id: TEAM, phone: PHONE, raw_message: text, source: "website", is_new_lead: false, received_at: new Date(NOW_MS).toISOString() }) }] };
}
async function run(event) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW_MS });
  const quiet = mock.method(console, "log", () => {});
  const quietErr = mock.method(console, "error", () => {});
  try {
    let settled = false;
    const p = handler(event);
    p.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 10_000 && !settled; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(1_000); }
    return await p;
  } finally {
    run.logs = quiet.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: c.arguments[0] }; } });
    quiet.mock.restore(); quietErr.mock.restore(); mock.timers.reset();
  }
}
const convRows = () => rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#CONV` && r.SK.startsWith(`${PHONE}#`));
const newRows  = (before) => convRows().filter((r) => !before.has(r.SK));

test("demo lead, 4 texts sent so far: the 5th goes out WITH the closing line, rows expire in 24 h", async () => {
  setup(); seedLead("demo"); seedHistory(4);
  const before = new Set(convRows().map((r) => r.SK));
  const out = await run(replyEvent("yes, pre-approved"));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 1);
  assert.equal(twilioFake.sent.length, 1);
  assert.ok(twilioFake.sent[0].body.includes(REPLY), twilioFake.sent[0].body);
  assert.ok(twilioFake.sent[0].body.includes(DEMO_CLOSING), "closing line on the 5th text");
  const added = newRows(before);
  assert.equal(added.length, 2);
  for (const r of added) assert.equal(r.expires_at, Math.floor(NOW_MS / 1000) + DEMO_TTL_S, `${r.role} row 24 h`);
  assert.ok(added.find((r) => r.role === "assistant").content.includes(DEMO_CLOSING));
});

test("demo lead, 5 texts sent: a further reply is stored (24 h) and answered by nothing — no model call, no text, turn done", async () => {
  setup(); seedLead("demo"); seedHistory(5);
  const before = new Set(convRows().map((r) => r.SK));
  const out = await run(replyEvent("and what about the HOA?"));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 0, "no spend");
  assert.equal(twilioFake.sent.length, 0);
  const added = newRows(before);
  assert.equal(added.length, 1); assert.equal(added[0].role, "user"); assert.equal(added[0].content, "and what about the HOA?");
  assert.equal(added[0].expires_at, Math.floor(NOW_MS / 1000) + DEMO_TTL_S);
  assert.equal(getRow(TABLE, "AITURN#msg-1", "TURN")?.stage, "sent");
  assert.equal(run.logs.some((l) => l.event === "AI_DEMO_CAP" && l.assistantTurns === 5), true);
});

test("demo lead, 2 texts sent: the 3rd is a normal text without the closing line", async () => {
  setup(); seedLead("demo"); seedHistory(2);
  await run(replyEvent("looking to buy in 2 months"));
  assert.equal(twilioFake.sent.length, 1);
  assert.equal(twilioFake.sent[0].body.includes(DEMO_CLOSING), false);
});

test("non-demo lead with 20 texts of history is NOT capped and keeps the 180-day rows (regression for the extra LEAD read)", async () => {
  setup(); seedLead("website"); seedHistory(20);
  const before = new Set(convRows().map((r) => r.SK));
  const out = await run(replyEvent("still interested"));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 1);
  assert.equal(twilioFake.sent.length, 1);
  assert.equal(twilioFake.sent[0].body.includes(DEMO_CLOSING), false);
  for (const r of newRows(before)) assert.equal(r.expires_at, Math.floor(NOW_MS / 1000) + 15_552_000);
});

test("no LEAD row at all (reply to an unknown lead reaching the AI): treated as non-demo, nothing throws", async () => {
  setup(); seedHistory(0);
  const out = await run(replyEvent("hello?"));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(twilioFake.sent.length, 1);
});
