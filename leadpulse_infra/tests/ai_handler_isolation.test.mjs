/**
 * AI Lambda handler — failure isolation inside one SQS batch (handler-level).
 *
 * Runs the REAL lambda_src/ai/index.mjs control flow against the in-memory
 * AWS/Twilio fakes (tests/_helpers), a scripted Anthropic `fetch` and mocked
 * timers (no real sleeps, fixed wall clock inside the send window). Proves,
 * per record of a batch_size=5 batch (lambda.tf ai_sqs):
 *   • a lead whose model call times out on every attempt is reported in
 *     batchItemFailures and nothing else; healthy leads before AND after it
 *     complete and are texted exactly once;
 *   • a redelivery of the whole batch (what SQS does after the visibility
 *     timeout) re-texts nobody: "sent" turn markers are skipped, the released
 *     marker of the failed lead lets it run in full;
 *   • transient 429 / 529 are retried in-process and still produce one text;
 *   • a record that cannot fit in the remaining Lambda time is deferred
 *     (failed without side effects) instead of being started and killed;
 *   • a paused / non-live tenant sends nothing at dispatch and the FUB
 *     timeline mirror does not record a text that never went out;
 *   • a DynamoDB failure before the send releases the marker and fails the item.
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
const { RECORD_TIME_BUDGET_MS } = await import("../lambda_src/ai/model_call.mjs");

const TABLE   = process.env.TABLE_NAME;
const TEAM    = "TEAM-aaaaaaaaaaaaaaaaaaaaaaaa";
const NOW_MS  = Date.parse("2026-10-12T16:00:00Z"); // 11:00 Central — inside the 8am–8pm send window for every US zone
const PHONES  = { A: "+15125550101", B: "+15125550102", C: "+15125550103", D: "+15125550104", E: "+15125550105" };

// ── scripted Anthropic API ────────────────────────────────────────────────────
// Behaviour per lead is keyed on the lead's property_address, which the
// handler puts in the synthetic opener ("I'm interested in <address>").
let script = {};
const calls = [];
function okResponse(text) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ content: [{ type: "text", text }] }) };
}
function errResponse(status, retryAfter = null) {
  return { ok: false, status, headers: { get: (h) => (h === "retry-after" ? retryAfter : null) }, text: async () => JSON.stringify({ error: { message: `status ${status}` } }) };
}
function timeoutError() { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; return e; }

globalThis.fetch = async (url, init) => {
  if (String(url).includes("api.anthropic.com")) {
    const body = JSON.parse(init.body);
    const last = body.messages.at(-1)?.content ?? "";
    const key  = last.match(/LEAD-[A-E]/)?.[0] ?? "default";
    const plan = script[key] ?? script.default ?? [];
    const n    = calls.filter((c) => c.key === key).length;
    calls.push({ key, attempt: n + 1, model: body.model, turns: body.messages.length });
    const step = plan[Math.min(n, plan.length - 1)];
    if (step === "timeout")  throw timeoutError();
    if (step === "network")  throw new Error("ECONNRESET");
    if (typeof step === "number") return errResponse(step);
    return okResponse(typeof step === "string" ? step : "Thanks for reaching out! When are you hoping to move?");
  }
  if (String(url).includes("resend")) return { ok: true, status: 200, json: async () => ({ id: "mail" }) };
  throw new Error(`unexpected fetch ${url}`);
};

function lead(key) {
  return {
    team_id: TEAM, lead_id: `LEAD#${PHONES[key]}`, phone: PHONES[key], name: `Lead ${key}`,
    email: `${key.toLowerCase()}@example.com`, source: "zillow", property_address: `LEAD-${key} Street`,
    price: "$500k", opted_in: true, received_at: new Date(NOW_MS).toISOString(), is_new_lead: true,
  };
}
function sqsEvent(keys) {
  return { Records: keys.map((k) => ({ messageId: `msg-${k}`, body: JSON.stringify(lead(k)) })) };
}
function seedTenant(extra = {}) {
  seed(TABLE, {
    PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam",
    twilio_number: "+15125550100", brokerage_name: "Test Realty", agent_name: "Alex", ai_persona_name: "Sarah",
    plan: "team", max_agents: 10, ...extra,
  });
}
function setup({ tenant = {} } = {}) {
  resetFake(); resetTwilio(); script = {}; calls.length = 0;
  fake.secrets.set(process.env.SECRET_ANTHROPIC, { api_key: "sk-test" });
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
  seedTenant(tenant);
}

// Run the handler under mocked timers so the retry backoff (setTimeout) and
// the clock (Date) are deterministic and instant.
async function run(event, context) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW_MS });
  const quiet = mock.method(console, "log", () => {});
  const quietErr = mock.method(console, "error", () => {});
  try {
    let settled = false;
    const p = handler(event, context);
    p.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 10_000 && !settled; i++) {
      await new Promise((r) => setImmediate(r));
      mock.timers.tick(1_000);
    }
    return await p;
  } finally {
    const logs = quiet.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: c.arguments[0] }; } });
    quiet.mock.restore(); quietErr.mock.restore(); mock.timers.reset();
    run.lastLogs = logs;
  }
}
const marker = (k) => getRow(TABLE, `AITURN#msg-${k}`, "TURN");
const convRows = (k) => rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#CONV` && r.SK.startsWith(`${PHONES[k]}#`));

// ── 1. one failing lead, healthy leads before and after ──────────────────────
test("batch isolation: a lead timing out on every attempt fails alone; leads before and after it are texted once", async () => {
  setup();
  script = { "LEAD-B": ["timeout", "timeout", "timeout"] };
  const out = await run(sqsEvent(["A", "B", "C"]));

  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-B" }] });
  assert.deepEqual(twilioFake.sent.map((m) => m.to), [PHONES.A, PHONES.C], "exactly one text to A and to C, none to B");
  assert.equal(calls.filter((c) => c.key === "LEAD-B").length, 3, "B used its full budget: 1 attempt + 2 retries");
  assert.equal(calls.filter((c) => c.key === "LEAD-A").length, 1);
  assert.equal(calls.filter((c) => c.key === "LEAD-C").length, 1);
  assert.equal(marker("A")?.stage, "sent");
  assert.equal(marker("C")?.stage, "sent");
  assert.equal(marker("B"), null, "the failed lead's marker is released so the redelivery re-runs it in full");
  assert.equal(convRows("A").length, 2, "user + assistant turn persisted for A");
  assert.equal(convRows("B").length, 0, "nothing persisted for the failed lead");
  assert.equal(twilioFake.sent.every((m) => m.statusCallback === "https://api.test.invalid/v1/webhook/twilio/status"), true, "every real send carries the delivery-status callback");
  const retries = run.lastLogs.filter((l) => l.event === "MODEL_CALL_RETRY");
  assert.equal(retries.length, 2);
  assert.equal(run.lastLogs.filter((l) => l.event === "AI_FAIL").length, 1);
});

// ── 2. replay of the same batch (SQS redelivery after the visibility timeout) ─
test("batch replay: sent turns are skipped (no second text), the failed lead runs in full once", async () => {
  setup();
  script = { "LEAD-B": ["timeout", "timeout", "timeout"] };
  await run(sqsEvent(["A", "B", "C"]));
  assert.equal(twilioFake.sent.length, 2);

  // The model is healthy again on the redelivery.
  script = {}; calls.length = 0;
  const out = await run(sqsEvent(["A", "B", "C"]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.deepEqual(twilioFake.sent.map((m) => m.to), [PHONES.A, PHONES.C, PHONES.B], "A and C were not re-texted; B was texted exactly once");
  assert.deepEqual(calls.map((c) => c.key), ["LEAD-B"], "no model call for the already-sent turns");
  assert.equal(run.lastLogs.filter((l) => l.event === "AI_TURN_ALREADY_SENT").length, 2);
  assert.equal(marker("B")?.stage, "sent");
});

// ── 3. transient statuses are retried in-process ─────────────────────────────
test("429 then 529 then 200: one text, three attempts, no batch failure", async () => {
  setup();
  script = { "LEAD-A": [429, 529, "Hi there!"] };
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 3);
  assert.equal(twilioFake.sent.length, 1);
  assert.match(twilioFake.sent[0].body, /^Hi there!/);
  assert.match(twilioFake.sent[0].body, /STOP/i, "first contact carries the opt-out disclosure");
});

test("a non-retryable 400 fails the record at once without a retry or a text", async () => {
  setup();
  script = { "LEAD-A": [400] };
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-A" }] });
  assert.equal(calls.length, 1);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(marker("A"), null);
});

// ── 4. remaining-time budget: never start a turn the Lambda cannot finish ────
test("remaining-time budget: records that cannot fit are deferred untouched (no marker, no model call, no text)", async () => {
  setup();
  // Lambda reports 240 s at start; pretend the first record consumed the
  // worst case so only ~30 s remain for the second.
  const remaining = [240_000, 30_000, 30_000];
  const context = { getRemainingTimeInMillis: () => remaining.shift() ?? 30_000 };
  const out = await run(sqsEvent(["A", "B", "C"]), context);

  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-B" }, { itemIdentifier: "msg-C" }] });
  assert.deepEqual(twilioFake.sent.map((m) => m.to), [PHONES.A]);
  assert.deepEqual(calls.map((c) => c.key), ["LEAD-A"]);
  assert.equal(marker("B"), null, "a deferred record is never claimed");
  assert.equal(marker("C"), null);
  assert.equal(run.lastLogs.filter((l) => l.event === "AI_TURN_DEFERRED_NO_BUDGET").length, 2);
  assert.ok(RECORD_TIME_BUDGET_MS >= 110_000 && RECORD_TIME_BUDGET_MS < 240_000 / 2 + 15_000,
    "budget covers one worst-case model call (3 × 30 s + capped backoff) and lets two records share a 240 s run");
});

test("remaining-time budget: without a context (direct invoke, tests) every record runs", async () => {
  setup();
  const out = await run(sqsEvent(["A", "B"]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(twilioFake.sent.length, 2);
});

// ── 5. tenant state at dispatch ──────────────────────────────────────────────
for (const [label, tenant] of [
  ["past_due subscription", { subscription_status: "past_due" }],
  ["canceled subscription", { subscription_status: "canceled" }],
  ["missing subscription_status", { subscription_status: undefined }],
  ["operator pause (sending_paused)", { sending_paused: true }],
]) {
  test(`dispatch gate — ${label}: model is called, no carrier send, turn is marked done, FUB mirror records no outbound text`, async () => {
    setup({ tenant });
    const out = await run(sqsEvent(["A"]));
    assert.deepEqual(out, { batchItemFailures: [] }, "a refused send is not retried (a redelivery cannot change the tenant state)");
    assert.equal(twilioFake.sent.length, 0);
    assert.equal(calls.length, 1, "the model is still called (the gate is at the provider boundary)");
    assert.equal(marker("A")?.stage, "sent");
    assert.equal(run.lastLogs.filter((l) => l.event === "SEND_PAUSED").length, 1);
    const assistant = convRows("A").find((r) => r.role === "assistant");
    assert.ok(assistant, "the assistant turn is persisted for operator recovery");
    assert.equal(assistant.send_status, "paused", "…and marked as never sent");
    const mirror = fake.invocations.find((i) => i.FunctionName.endsWith("-crm_sync"));
    const outbound = (mirror?.Payload?.text_log ?? []).filter((e) => e.direction === "out");
    assert.equal(outbound.length, 0, "the FUB timeline must not show a text the lead never received");
  });
}

test("opt-out suppression: no model call, no text, turn marked done", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#OPTOUT`, SK: PHONES.A, at: NOW_MS });
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 0);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(marker("A")?.stage, "sent");
});

test("human-takeover pause: inbound reply is kept and mirrored, nothing is sent", async () => {
  setup();
  seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: PHONES.A, reason: "human_text" });
  const ev = sqsEvent(["A"]);
  ev.Records[0].body = JSON.stringify({ ...lead("A"), raw_message: "is the house still available?" });
  const out = await run(ev);
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(calls.length, 0);
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(convRows("A").length, 1);
  const mirror = fake.invocations.find((i) => i.FunctionName.endsWith("-crm_sync"));
  assert.deepEqual(mirror?.Payload?.text_log?.map((e) => e.direction), ["in"]);
});

// ── 5b. T2: takeover begins DURING the model call ────────────────────────────
test("takeover re-check: a pause written while the model is thinking stops the send; inbound kept, turn marked done, no model retry", async () => {
  setup();
  // The scripted model answers only after the pause row appears — the agent
  // started texting from FUB between the early pause check and the reply.
  script.default = ["Great question! When are you hoping to move?"];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.anthropic.com")) seed(TABLE, { PK: `TEAM#${TEAM}#PAUSE`, SK: PHONES.A, reason: "human_text" });
    return origFetch(url, init);
  };
  try {
    const ev = sqsEvent(["A"]);
    ev.Records[0].body = JSON.stringify({ ...lead("A"), raw_message: "can we do saturday?" });
    const out = await run(ev);
    assert.deepEqual(out, { batchItemFailures: [] });
    assert.equal(calls.length, 1, "one model call, no retry");
    assert.equal(twilioFake.sent.length, 0, "nothing texted on top of the agent");
    assert.equal(marker("A")?.stage, "sent", "turn is done, a redelivery will not re-run it");
    const conv = convRows("A");
    assert.equal(conv.length, 1); assert.equal(conv[0].role, "user"); assert.equal(conv[0].content, "can we do saturday?");
    const mirror = fake.invocations.find((i) => i.FunctionName.endsWith("-crm_sync"));
    assert.deepEqual(mirror?.Payload?.text_log?.map((e) => e.direction), ["in"]);
    assert.ok(run.lastLogs.some((l) => l.event === "AI_SUPPRESSED_PAUSED_LATE" && l.reason === "human_text"));
    assert.ok(!rows(TABLE, (r) => r.PK === `TEAM#${TEAM}#APPT`).length, "no appointment is booked for a lead a human took over");
  } finally { globalThis.fetch = origFetch; }
});
test("takeover re-check: no pause → the turn is sent exactly as before (regression guard for the extra read)", async () => {
  setup();
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [] });
  assert.equal(twilioFake.sent.length, 1);
  assert.equal(convRows("A").length, 2, "user + assistant turns");
  assert.ok(!run.lastLogs.some((l) => l.event === "AI_SUPPRESSED_PAUSED_LATE"));
});
test("takeover re-check: a DynamoDB failure on the second pause read fails the item without a text (fail closed, retried)", async () => {
  setup();
  let gets = 0;
  fake.failNext = { command: "GetCommand", when: (i) => i.Key?.PK === `TEAM#${TEAM}#PAUSE` && ++gets === 2 };
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-A" }] });
  assert.equal(twilioFake.sent.length, 0);
  assert.equal(marker("A"), null, "marker released for the redelivery");
});

// ── 6. infrastructure failure before the send ────────────────────────────────
test("DynamoDB failure before the send: marker released, item failed, nothing texted; the next record still runs", async () => {
  setup();
  fake.failNext = { command: "QueryCommand", error: Object.assign(new Error("ProvisionedThroughputExceeded"), { name: "ProvisionedThroughputExceededException" }) };
  const out = await run(sqsEvent(["A", "B"]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-A" }] });
  assert.deepEqual(twilioFake.sent.map((m) => m.to), [PHONES.B]);
  assert.equal(marker("A"), null);
  assert.equal(marker("B")?.stage, "sent");
});

test("Twilio rejects the send: marker released, item failed (nothing reached the lead), retried later", async () => {
  setup();
  twilioFake.onCreate = () => { const e = new Error("Twilio 21610 unsubscribed"); e.status = 400; throw e; };
  const out = await run(sqsEvent(["A"]));
  assert.deepEqual(out, { batchItemFailures: [{ itemIdentifier: "msg-A" }] });
  assert.equal(marker("A"), null);
  assert.equal(convRows("A").length, 0);
});
