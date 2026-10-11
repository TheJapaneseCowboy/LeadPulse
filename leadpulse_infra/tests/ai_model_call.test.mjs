import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  callModel, capHistory, parseRetryAfterMs, isRetryableStatus, isTimeoutError,
  DEFAULT_TIMEOUT_MS, DEFAULT_RETRIES, DEFAULT_BACKOFF_MS, RETRY_AFTER_CAP_MS, MAX_HISTORY_TURNS,
} from "../lambda_src/ai/model_call.mjs";

// Model call hardening: bounded timeout, status-aware retries, history cap.
// fetch / sleep / log are injected so nothing here touches the network or waits.

const MSGS = [{ role: "user", content: "hi" }];

function okResponse(content = [{ type: "text", text: "hello" }], { status = 200 } = {}) {
  return { ok: true, status, headers: new Headers(), json: async () => ({ content }), text: async () => JSON.stringify({ content }) };
}
function errResponse(status, { headers = {}, body = `{"type":"error","error":{"type":"x","message":"boom ${status}"}}` } = {}) {
  return { ok: false, status, headers: new Headers(headers), json: async () => JSON.parse(body), text: async () => body };
}

/** Scripted fetch: each entry is a response object, or an Error to reject with. */
function scripted(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = script[calls.length - 1];
    if (step === undefined) throw new Error(`fetch called ${calls.length} times, script has ${script.length}`);
    if (step instanceof Error || (step && typeof step === "object" && !("ok" in step) && "name" in step)) throw step;
    return step;
  };
  return { fetchImpl, calls };
}
function harness(script, extra = {}) {
  const { fetchImpl, calls } = scripted(script);
  const sleeps = [], logs = [];
  const opts = {
    apiKey: "sk-test", model: "model-under-test", system: "sys", messages: MSGS,
    fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, log: (e) => logs.push(e),
    ...extra,
  };
  return { opts, calls, sleeps, logs };
}

// ── defaults / request shape ─────────────────────────────────────────────────
test("defaults: 30 s per attempt, 2 retries, 1 s / 2 s backoff, retry-after capped at 10 s, 40-turn cap", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_RETRIES, 2);
  assert.deepEqual(DEFAULT_BACKOFF_MS, [1000, 2000]);
  assert.equal(RETRY_AFTER_CAP_MS, 10_000);
  assert.equal(MAX_HISTORY_TURNS, 40);
  // Worst case must stay well under the ai lambda's 240 s timeout (lambda.tf).
  const worst = (DEFAULT_RETRIES + 1) * DEFAULT_TIMEOUT_MS + DEFAULT_BACKOFF_MS.reduce((a, b) => a + b, 0);
  assert.equal(worst, 93_000);
  const worstWithRetryAfter = (DEFAULT_RETRIES + 1) * DEFAULT_TIMEOUT_MS + DEFAULT_RETRIES * RETRY_AFTER_CAP_MS;
  assert.equal(worstWithRetryAfter, 110_000);
  assert.ok(worstWithRetryAfter < 240_000);
});

test("success first try: returns joined text, attempts 1, status 200; request carries key, version, model, system, messages, a timeout signal", async () => {
  const h = harness([okResponse([{ type: "text", text: "Hel" }, { type: "tool_use", id: "x" }, { type: "text", text: "lo" }])]);
  const r = await callModel(h.opts);
  assert.deepEqual(r, { text: "Hello", model: "model-under-test", attempts: 1, status: 200 });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(h.logs, []);
  const { url, init } = h.calls[0];
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["x-api-key"], "sk-test");
  assert.equal(init.headers["anthropic-version"], "2023-06-01");
  assert.equal(init.headers["content-type"], "application/json");
  assert.ok(init.signal instanceof AbortSignal, "per-attempt AbortSignal.timeout");
  assert.deepEqual(JSON.parse(init.body), { model: "model-under-test", max_tokens: 512, system: "sys", messages: MSGS });
});

test("maxTokens is passed through; system omitted from the body when not given", async () => {
  const h = harness([okResponse()], { maxTokens: 64, system: undefined });
  await callModel(h.opts);
  const body = JSON.parse(h.calls[0].init.body);
  assert.equal(body.max_tokens, 64);
  assert.equal("system" in body, false);
});

test("each attempt gets a fresh, not-yet-aborted signal; an exhausted timeout aborts it", async () => {
  const h = harness([errResponse(503), okResponse()], { timeoutMs: 5 });
  await callModel(h.opts);
  assert.equal(h.calls.length, 2);
  assert.notEqual(h.calls[0].init.signal, h.calls[1].init.signal);
  assert.equal(h.calls[1].init.signal.aborted, false);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.calls[0].init.signal.aborted, true);
});

// ── retries ──────────────────────────────────────────────────────────────────
test("429 then success: attempts 2, first backoff slept, one MODEL_CALL_RETRY log", async () => {
  const h = harness([errResponse(429), okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 2);
  assert.equal(r.status, 200);
  assert.equal(r.text, "hello");
  assert.deepEqual(h.sleeps, [1000]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].event, "MODEL_CALL_RETRY");
  assert.equal(h.logs[0].level, "WARN");
  assert.equal(h.logs[0].status, 429);
  assert.equal(h.logs[0].reason, "http_429");
  assert.equal(h.logs[0].attempt, 1);
  assert.equal(h.logs[0].delay_ms, 1000);
  assert.equal(h.logs[0].model, "model-under-test");
});

test("529 then 500 then success: attempts 3, both backoffs used in order", async () => {
  const h = harness([errResponse(529), errResponse(500), okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 3);
  assert.deepEqual(h.sleeps, [1000, 2000]);
  assert.deepEqual(h.logs.map((l) => [l.status, l.reason, l.attempt]), [[529, "http_529", 1], [500, "http_500", 2]]);
});

test("500 three times: throws with status 500 and attempts 3; no fourth fetch; two retries logged", async () => {
  const h = harness([errResponse(500), errResponse(500), errResponse(500)]);
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.status, 500);
  assert.equal(err.attempts, 3);
  assert.match(err.message, /Anthropic API 500 after 3 attempt/);
  assert.match(err.message, /boom 500/, "server error message surfaced");
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.sleeps, [1000, 2000]);
  assert.equal(h.logs.length, 2);
});

test("every 5xx is retryable, 429 and 529 too; 4xx other than 429 and 2xx/3xx are not", () => {
  for (const s of [429, 500, 502, 503, 504, 529, 599]) assert.equal(isRetryableStatus(s), true, String(s));
  for (const s of [200, 201, 204, 301, 400, 401, 403, 404, 408, 413, 422]) assert.equal(isRetryableStatus(s), false, String(s));
});

test("timeout (TimeoutError from the aborted signal) then success: retried with reason=timeout", async () => {
  const h = harness([{ name: "TimeoutError", message: "The operation was aborted due to timeout" }, okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 2);
  assert.deepEqual(h.sleeps, [1000]);
  assert.equal(h.logs[0].reason, "timeout");
  assert.equal(h.logs[0].status, null);
});

test("AbortError counts as a timeout too", async () => {
  const abort = new Error("aborted"); abort.name = "AbortError";
  const h = harness([abort, okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 2);
  assert.equal(h.logs[0].reason, "timeout");
  assert.equal(isTimeoutError(abort), true);
  assert.equal(isTimeoutError(new TypeError("fetch failed")), false);
  assert.equal(isTimeoutError(undefined), false);
});

test("timeouts on every attempt: throws with status null, attempts 3 and the timeout in the message", async () => {
  const t = () => { const e = new Error("timeout"); e.name = "TimeoutError"; return e; };
  const h = harness([t(), t(), t()], { timeoutMs: 1234 });
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.equal(err.status, null);
  assert.equal(err.attempts, 3);
  assert.match(err.message, /timeout after 1234 ms after 3 attempt/);
  assert.equal(err.cause?.name, "TimeoutError");
  assert.deepEqual(h.sleeps, [1000, 2000]);
});

test("network error (TypeError: fetch failed) is retried; exhausted → status null with the cause", async () => {
  const h = harness([new TypeError("fetch failed"), okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 2);
  assert.equal(h.logs[0].reason, "network");

  const h2 = harness([new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed")]);
  const err = await callModel(h2.opts).then(() => null, (e) => e);
  assert.equal(err.status, null);
  assert.equal(err.attempts, 3);
  assert.match(err.message, /network error \(fetch failed\) after 3 attempt/);
  assert.ok(err.cause instanceof TypeError);
});

// ── no retry ─────────────────────────────────────────────────────────────────
test("400 → no retry: throws immediately with attempts 1, status 400, one fetch, no sleep, no retry log", async () => {
  const h = harness([errResponse(400), okResponse()]);
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.equal(err.status, 400);
  assert.equal(err.attempts, 1);
  assert.match(err.message, /^Anthropic API 400: boom 400$/);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(h.logs, []);
});

test("401 / 403 / 404 / 413 are not retried either", async () => {
  for (const status of [401, 403, 404, 413]) {
    const h = harness([errResponse(status), okResponse()]);
    const err = await callModel(h.opts).then(() => null, (e) => e);
    assert.equal(err.status, status);
    assert.equal(err.attempts, 1);
    assert.equal(h.calls.length, 1, `status ${status} must not retry`);
  }
});

test("retries: 0 → a 503 throws after the single attempt", async () => {
  const h = harness([errResponse(503)], { retries: 0 });
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.equal(err.status, 503);
  assert.equal(err.attempts, 1);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("non-JSON / unreadable error bodies still produce a status-only message", async () => {
  const h = harness([errResponse(400, { body: "<html>nope</html>" })]);
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.equal(err.message, "Anthropic API 400: <html>nope</html>");

  const noText = { ok: false, status: 404, headers: new Headers() };   // minimal fetch-like object
  const h2 = harness([noText]);
  const err2 = await callModel(h2.opts).then(() => null, (e) => e);
  assert.equal(err2.message, "Anthropic API 404");
  assert.equal(err2.status, 404);
});

// ── retry-after ──────────────────────────────────────────────────────────────
test("retry-after (seconds) is honoured instead of the backoff, and capped at 10 s", async () => {
  const h = harness([errResponse(429, { headers: { "retry-after": "3" } }), okResponse()]);
  await callModel(h.opts);
  assert.deepEqual(h.sleeps, [3000]);
  assert.equal(h.logs[0].delay_ms, 3000);

  const capped = harness([errResponse(529, { headers: { "retry-after": "120" } }), okResponse()]);
  await callModel(capped.opts);
  assert.deepEqual(capped.sleeps, [RETRY_AFTER_CAP_MS]);
});

test("retry-after that is missing or not sane falls back to the backoff", async () => {
  for (const value of [undefined, "", "soon", "-5", "NaN", "Infinity", "1e9"]) {
    const headers = value === undefined ? {} : { "retry-after": value };
    const h = harness([errResponse(429, { headers }), okResponse()]);
    await callModel(h.opts);
    assert.deepEqual(h.sleeps, [1000], `retry-after=${JSON.stringify(value)}`);
  }
});

test("parseRetryAfterMs: delta-seconds, HTTP-date (future / past), garbage, cap", () => {
  const now = Date.parse("2026-10-11T10:00:00Z");
  assert.equal(parseRetryAfterMs("2", { nowMs: now }), 2000);
  assert.equal(parseRetryAfterMs("0", { nowMs: now }), 0);
  assert.equal(parseRetryAfterMs("0.5", { nowMs: now }), 500);
  assert.equal(parseRetryAfterMs(" 4 ", { nowMs: now }), 4000);
  assert.equal(parseRetryAfterMs("99", { nowMs: now }), RETRY_AFTER_CAP_MS);
  assert.equal(parseRetryAfterMs("99", { nowMs: now, capMs: 500 }), 500);
  assert.equal(parseRetryAfterMs("Sun, 11 Oct 2026 10:00:05 GMT", { nowMs: now }), 5000);
  assert.equal(parseRetryAfterMs("Sun, 11 Oct 2026 09:59:00 GMT", { nowMs: now }), null, "past date → not sane");
  assert.equal(parseRetryAfterMs("Sun, 11 Oct 2026 11:00:00 GMT", { nowMs: now }), RETRY_AFTER_CAP_MS, "far future date → capped");
  for (const bad of [null, undefined, "", "   ", "abc", "-1", "1,5", {}]) assert.equal(parseRetryAfterMs(bad, { nowMs: now }), null, String(bad));
});

test("a response without a headers object (minimal mock) still retries on the backoff", async () => {
  const h = harness([{ ok: false, status: 503, text: async () => "" }, okResponse()]);
  const r = await callModel(h.opts);
  assert.equal(r.attempts, 2);
  assert.deepEqual(h.sleeps, [1000]);
});

test("backoff: later retries reuse the last entry; empty array falls back to the defaults", async () => {
  const h = harness([errResponse(500), errResponse(500), errResponse(500), okResponse()], { retries: 3, backoffMs: [7] });
  await callModel(h.opts);
  assert.deepEqual(h.sleeps, [7, 7, 7]);
  const h2 = harness([errResponse(500), okResponse()], { backoffMs: [] });
  await callModel(h2.opts);
  assert.deepEqual(h2.sleeps, [1000]);
});

// ── input validation (before any fetch) ──────────────────────────────────────
test("missing apiKey / model / messages → throws before any fetch", async () => {
  const cases = [
    [{ apiKey: undefined }, /apiKey/],
    [{ apiKey: "" }, /apiKey/],
    [{ apiKey: 123 }, /apiKey/],
    [{ model: undefined }, /model/],
    [{ model: "" }, /model/],
    [{ messages: undefined }, /messages/],
    [{ messages: [] }, /messages/],
    [{ messages: "hi" }, /messages/],
    [{ messages: null }, /messages/],
    [{ fetchImpl: "nope" }, /fetchImpl/],
  ];
  for (const [override, re] of cases) {
    const h = harness([okResponse()], override);
    await assert.rejects(callModel(h.opts), re, JSON.stringify(override));
    assert.equal(h.calls.length, 0, `fetch must not run for ${JSON.stringify(override)}`);
  }
  await assert.rejects(callModel(), /apiKey/);
  await assert.rejects(callModel(undefined), /apiKey/);
});

// ── response parsing ─────────────────────────────────────────────────────────
test("response with no content blocks → text ''; non-text blocks ignored; odd shapes tolerated", async () => {
  for (const content of [[], undefined, null, "weird", [{ type: "tool_use" }], [{ type: "text" }], [null]]) {
    const h = harness([{ ok: true, status: 200, headers: new Headers(), json: async () => ({ content }) }]);
    const r = await callModel(h.opts);
    assert.equal(r.text, "", JSON.stringify(content));
    assert.equal(r.attempts, 1);
  }
  const h = harness([{ ok: true, status: 200, headers: new Headers(), json: async () => null }]);
  assert.equal((await callModel(h.opts)).text, "");
});

test("malformed JSON body on a 2xx → throws (status 200, attempts 1), not retried", async () => {
  const bad = { ok: true, status: 200, headers: new Headers(), json: async () => { throw new SyntaxError("Unexpected token <"); } };
  const h = harness([bad, okResponse()]);
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.status, 200);
  assert.equal(err.attempts, 1);
  assert.match(err.message, /malformed JSON body/);
  assert.ok(err.cause instanceof SyntaxError);
  assert.equal(h.calls.length, 1);
});

test("malformed JSON after a retry reports the real attempt count", async () => {
  const bad = { ok: true, status: 200, headers: new Headers(), json: async () => { throw new SyntaxError("x"); } };
  const h = harness([errResponse(529), bad]);
  const err = await callModel(h.opts).then(() => null, (e) => e);
  assert.equal(err.attempts, 2);
  assert.equal(err.status, 200);
});

// ── history cap ──────────────────────────────────────────────────────────────
const turn = (i, role) => ({ role, content: `t${i}` });
const alternating = (n, first = "user") => Array.from({ length: n }, (_, i) => turn(i, (i % 2 === 0) === (first === "user") ? "user" : "assistant"));

test("capHistory: 45 turns → newest 40; 40 → 40; 3 → 3; empty → []; undefined/null/non-array → []", () => {
  const h45 = alternating(45, "assistant");          // index 5 is a user turn → clean cut
  const capped = capHistory(h45);
  assert.equal(capped.length, 40);
  assert.deepEqual(capped, h45.slice(-40));
  assert.equal(capped[capped.length - 1], h45[44], "newest turn kept");
  assert.equal(capHistory(alternating(40)).length, 40);
  assert.deepEqual(capHistory(alternating(3)), alternating(3));
  assert.deepEqual(capHistory(alternating(7)), alternating(7), "short conversations pass through untouched");
  assert.deepEqual(capHistory([]), []);
  assert.deepEqual(capHistory(undefined), []);
  assert.deepEqual(capHistory(null), []);
  assert.deepEqual(capHistory("nope"), []);
  assert.deepEqual(capHistory({ length: 3 }), []);
});

test("capHistory: a window opening on an assistant turn is trimmed to start with a user turn; custom max", () => {
  const h45 = alternating(45, "user");               // index 5 is an assistant turn
  const capped = capHistory(h45);
  assert.equal(capped.length, 39);
  assert.equal(capped[0].role, "user");
  assert.deepEqual(capped, h45.slice(-39));
  assert.equal(capped[capped.length - 1], h45[44]);
  assert.deepEqual(capHistory(alternating(10), 4), alternating(10).slice(-4));
  assert.deepEqual(capHistory(alternating(10), 3), alternating(10).slice(-2));   // index 7 is assistant → 2 left
  assert.equal(capHistory(alternating(10), 0).length, 1, "max < 1 still keeps the newest (inbound) turn");
  assert.deepEqual(capHistory([turn(0, "assistant"), turn(1, "assistant")]), [turn(0, "assistant"), turn(1, "assistant")], "no user turn at all → window unchanged");
  assert.equal(alternating(45).length, 45, "fixture sanity");
});

test("capHistory never mutates its input", () => {
  const h = alternating(50);
  const snapshot = JSON.stringify(h);
  capHistory(h);
  assert.equal(JSON.stringify(h), snapshot);
});

// ── wiring contract: ai/index.mjs uses the hardened call, not raw fetch ──────
test("ai/index.mjs calls callModel on capHistory(history) and no longer fetches the Messages API inline", () => {
  const src = readFileSync(new URL("../lambda_src/ai/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('from "./model_call.mjs"'), "model_call.mjs imported");
  assert.equal(src.includes("https://api.anthropic.com/v1/messages"), false, "no inline Messages API fetch");
  assert.match(src, /const \{ text: aiRaw \} = await callModel\(\{/);
  assert.match(src, /messages:\s*capHistory\(history\)/);
  assert.match(src, /apiKey:\s*secrets\.anthropic\.api_key/);
  assert.match(src, /maxTokens:\s*512/);
  // Model selection still keys off the full in-memory history (unchanged rule).
  assert.match(src, /const model\s*=\s*history\.length > 6/);
  // The inbound turn is pushed before the call, so it is the newest turn in the window.
  assert.ok(src.indexOf("history.push({ role: \"user\", content: inboundText })") < src.indexOf("await callModel("));
});
