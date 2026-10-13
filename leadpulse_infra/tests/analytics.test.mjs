/**
 * GA4 sales intelligence — server-side emitter (lambda_src/<emitter>/analytics.mjs).
 * Negative cases first: PII never leaves, no consent → no event, test tenants
 * never counted, duplicates suppressed, outages never throw.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  sanitizeParams, safeValue, buildMpPayload, dedupKey, dedupItem, DEDUP_CONDITION,
  acquisitionFromBrowser, acquisitionFromMetadata, purchaseParams, sendGa4, emitAnalytics,
  EVENT_PARAMS, ERROR_CODES, STEP_NAMES, MP_ENDPOINT,
} from "../lambda_src/stripe_webhook/analytics.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// ── PII and allowlists ────────────────────────────────────────────────────────
test("safeValue drops e-mails, phone-like strings, objects and non-finite numbers; caps strings at 100", () => {
  assert.equal(safeValue("broker@example.com"), undefined);
  assert.equal(safeValue("call 512-555-0142 now"), undefined);
  assert.equal(safeValue("+1 (512) 555 0142"), undefined);
  assert.equal(safeValue({ a: 1 }), undefined);
  assert.equal(safeValue(NaN), undefined);
  assert.equal(safeValue("x".repeat(200)).length, 100);
  assert.equal(safeValue(497), 497); assert.equal(safeValue(true), true); assert.equal(safeValue("team"), "team");
});
test("sanitizeParams keeps only the allowlisted keys per event, maps unknown error codes to 'unknown', rejects unknown steps/events", () => {
  const p = sanitizeParams("purchase", { transaction_id: "in_1", currency: "USD", value: 497, items: [{ item_id: "team_monthly", item_name: "Team plan (monthly)", price: 497, quantity: 1 }], email: "x@y.com", plan_id: "team", raw: "drop" });
  assert.deepEqual(Object.keys(p).sort(), ["currency", "items", "plan_id", "transaction_id", "value"]);
  assert.equal(sanitizeParams("checkout_error", { error_stage: "session_create", error_code: "TypeError: boom at line 3" }).error_code, "unknown");
  assert.equal(sanitizeParams("onboarding_step_completed", { step_name: "something_else" }), null);
  assert.equal(sanitizeParams("not_an_event", {}), null);
  for (const ev of Object.keys(EVENT_PARAMS)) assert.ok(!EVENT_PARAMS[ev].some((k) => /email|phone|first_name|last_name|business_name|signature|ein|address|lead|agent_id|team_id/.test(k)), `${ev} allowlist carries a PII-looking key`);
  assert.ok(ERROR_CODES.includes("price_misconfigured") && STEP_NAMES.includes("sources_configured"));
});

// ── payload ───────────────────────────────────────────────────────────────────
test("buildMpPayload: client_id + non_personalized_ads + one engaged event; no stale timestamps; null without consent", () => {
  const b = buildMpPayload({ clientId: "123456789.987654321", sessionId: "1700000000", event: "sign_up", params: { method: "password", plan_id: "team" }, timestampMs: Date.now() - 1000 });
  assert.equal(b.client_id, "123456789.987654321"); assert.equal(b.non_personalized_ads, true);
  assert.equal(b.events[0].name, "sign_up"); assert.equal(b.events[0].params.session_id, "1700000000"); assert.equal(b.events[0].params.engagement_time_msec, 1);
  assert.ok(b.timestamp_micros > 0);
  const old = buildMpPayload({ clientId: "1.2", event: "sign_up", params: { method: "password" }, timestampMs: Date.now() - 5 * 86_400_000 });
  assert.equal(old.timestamp_micros, undefined, "an event older than GA4's window is sent at receive time, never backdated");
  assert.equal(buildMpPayload({ clientId: null, event: "sign_up", params: {} }), null);
});
test("dedup key lives inside the tenant partition and the item carries a TTL", () => {
  assert.deepEqual(dedupKey("TEAM-x", "purchase", "cs_1"), { PK: "TEAM#TEAM-x", SK: "GA4#purchase#cs_1" });
  const it = dedupItem("TEAM-x", "texting_activated", "once", 1_000_000);
  assert.equal(it.expires_at, 1000 + 90 * 86_400); assert.equal(DEDUP_CONDITION, "attribute_not_exists(PK)");
});

// ── acquisition record ────────────────────────────────────────────────────────
test("acquisitionFromBrowser accepts only a GA client id, numeric session id and token-shaped UTM values; round-trips through Stripe metadata", () => {
  const md = acquisitionFromBrowser({
    client_id: "1234567890.1234567890", session_id: "1700000000",
    last_touch: { source: "outbound_email", medium: "email", campaign: "team_launch_2026_10", content: "email_a_touch1", id: "tl_2026_10", at: 1_700_000_000_000, email: "x@y.com" },
    first_touch: { source: "linkedin", medium: "social", campaign: "Team Launch!", at: 1_699_000_000_000 },
  });
  assert.equal(md.ga_client_id, "1234567890.1234567890"); assert.equal(md.utm_source, "outbound_email"); assert.equal(md.ft_source, "linkedin");
  assert.equal(md.ft_campaign, undefined, "a value with spaces/punctuation is not a campaign token");
  assert.equal(Object.keys(md).some((k) => k.includes("email")), false);
  const row = acquisitionFromMetadata(md);
  assert.equal(row.client_id, "1234567890.1234567890"); assert.equal(row.last_touch.source, "outbound_email"); assert.equal(row.first_touch.source, "linkedin"); assert.equal(row.last_touch.at, 1_700_000_000_000);
  assert.deepEqual(acquisitionFromBrowser({ client_id: "GA1.1.123.456", session_id: "abc" }), {}, "raw cookie value or non-numeric session are rejected");
  assert.equal(acquisitionFromMetadata({ team_id: "x" }), null);
});

// ── purchase ──────────────────────────────────────────────────────────────────
test("purchaseParams uses Stripe's settled subtotal (tax excluded), the invoice id, and never a hardcoded price", () => {
  const p = purchaseParams({ id: "cs_1", invoice: "in_1", subscription: "sub_1", currency: "usd", amount_subtotal: 24850, amount_total: 26900, total_details: { amount_tax: 2050 }, metadata: { plan: "team" } });
  assert.equal(p.transaction_id, "in_1"); assert.equal(p.value, 248.5); assert.equal(p.tax, 20.5); assert.equal(p.currency, "USD");
  assert.deepEqual(p.items, [{ item_id: "team_monthly", item_name: "Team plan (monthly)", price: 248.5, quantity: 1 }]);
  assert.equal(purchaseParams({ id: "cs_2", amount_total: 49700, metadata: { plan: "team" } }).transaction_id, "cs_2");
});

// ── sender + emitter ──────────────────────────────────────────────────────────
test("sendGa4: skipped without secret or consent; posts to the MP endpoint; a timeout or network error never throws", async () => {
  assert.deepEqual(await sendGa4({ secret: null, clientId: "1.2", event: "sign_up", params: {} }), { ok: false, skipped: "not_configured" });
  assert.deepEqual(await sendGa4({ secret: { measurement_id: "G-X", api_secret: "s" }, clientId: null, event: "sign_up", params: {} }), { ok: false, skipped: "no_consent" });
  const calls = [];
  const r = await sendGa4({ secret: { measurement_id: "G-X", api_secret: "s" }, clientId: "1.2", event: "sign_up", params: { method: "password" }, fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { status: 204 }; } });
  assert.equal(r.ok, true); assert.ok(calls[0].url.startsWith(MP_ENDPOINT)); assert.ok(calls[0].url.includes("api_secret=s")); assert.equal(calls[0].body.events[0].name, "sign_up");
  const bad = await sendGa4({ secret: { measurement_id: "G-X", api_secret: "s" }, clientId: "1.2", event: "sign_up", params: { method: "password" }, fetchImpl: async () => { throw new Error("ECONNRESET"); } });
  assert.equal(bad.ok, false); assert.equal(bad.error, "network");
});
test("emitAnalytics: test tenants and no-consent tenants are skipped; the dedup row is written before the send; a duplicate never sends twice", async () => {
  const logs = []; const puts = []; const sends = [];
  const PutCommand = class { constructor(input) { this.input = input; } };
  const ddb = { send: async (cmd) => { if (puts.some((p) => p.Item.SK === cmd.input.Item.SK)) { const e = new Error("dup"); e.name = "ConditionalCheckFailedException"; throw e; } puts.push(cmd.input); return {}; } };
  const getSecret = async () => ({ measurement_id: "G-X", api_secret: "s" });
  globalThis.fetch = async (url, init) => { sends.push(JSON.parse(init.body)); return { status: 204 }; };
  const log = (o) => logs.push(o);
  const team = { analytics: { client_id: "1.2", session_id: "3" } };
  await emitAnalytics({ ddb, PutCommand, getSecret, teamId: "T", team: { ...team, simulated: true }, event: "sign_up", params: { method: "password" }, log });
  assert.equal(logs.at(-1).event, "GA4_EVENT_SKIPPED"); assert.equal(logs.at(-1).reason, "test_tenant");
  await emitAnalytics({ ddb, PutCommand, getSecret, teamId: "T", team: {}, event: "sign_up", params: { method: "password" }, log });
  assert.equal(logs.at(-1).reason, "no_consent"); assert.equal(sends.length, 0);
  await emitAnalytics({ ddb, PutCommand, getSecret, teamId: "T", team, event: "sign_up", params: { method: "password" }, log });
  assert.equal(logs.at(-1).event, "GA4_EVENT_SENT"); assert.equal(sends.length, 1); assert.equal(puts[0].ConditionExpression, DEDUP_CONDITION);
  await emitAnalytics({ ddb, PutCommand, getSecret, teamId: "T", team, event: "sign_up", params: { method: "password" }, log });
  assert.equal(logs.at(-1).event, "GA4_EVENT_DUPLICATE"); assert.equal(sends.length, 1);
  const r = await emitAnalytics({ ddb: { send: async () => { throw new Error("ddb down"); } }, PutCommand, getSecret, teamId: "T", team, event: "sign_up", params: {}, log });
  assert.equal(r.ok, false); assert.equal(logs.at(-1).event, "GA4_EVENT_FAILED", "an analytics failure is logged, never thrown into the business path");
});

// ── copies + contracts ───────────────────────────────────────────────────────
test("analytics.mjs copies are byte-identical across the five emitters", () => {
  const canonical = read("../lambda_src/stripe_webhook/analytics.mjs");
  for (const d of ["checkout", "onboarding", "dashboard", "fub_oauth_callback"]) assert.equal(read(`../lambda_src/${d}/analytics.mjs`), canonical, `${d} drifted`);
});
test("each emitter is wired: imports the module, has the GA4 secret env + IAM grant, and the browser never sees the api_secret", () => {
  for (const [d, ev] of [["stripe_webhook", "purchase"], ["onboarding", "sign_up"], ["dashboard", "texting_activated"], ["fub_oauth_callback", "fub_connected"], ["checkout", "checkout_error"]]) {
    const src = read(`../lambda_src/${d}/index.mjs`);
    assert.match(src, /from "\.\/analytics\.mjs"/, `${d} must import analytics.mjs`);
    assert.ok(src.includes(ev), `${d} must emit ${ev}`);
  }
  const tf = read("../lambda.tf");
  assert.equal((tf.match(/SECRET_GA4 = "\$\{local\.secret_ns\}\/ga4\/main"/g) || []).length, 5);
  const an = read("../analytics.tf");
  for (const r of ["stripe_webhook", "onboarding", "dashboard", "fub_oauth_callback", "checkout"]) assert.ok(an.includes(`${r} `) || an.includes(`${r}=`) || an.includes(`${r}\n`), `analytics.tf grants ${r}`);
  const site = read("../../code/website/script/checkout.js");
  assert.doesNotMatch(site, /api_secret|mp\/collect/, "the browser must never hold the Measurement Protocol secret");
});
