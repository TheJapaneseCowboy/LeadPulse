/**
 * Public demo intake — handler level. Runs the REAL lambda_src/ingest/index.mjs
 * against the in-memory AWS fakes (tests/_helpers): the demo branch (flag,
 * validation, caps, consent, token, status read, 24 h rows) and, because the
 * lead write was refactored into one shared function, the signed webhook
 * path too (regression guard: identical LEAD / consent / queue records).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { register } from "node:module";
import { fake, resetFake, seed, getRow, rows } from "./_helpers/fake_aws_sdk.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.CONSENT_TABLE  = "leadpulse-test-consent";
process.env.LEAD_QUEUE_URL = "https://sqs.test.invalid/lead";
process.env.SECRET_TWILIO  = "leadpulse/test/twilio";

const { handler } = await import("../lambda_src/ingest/index.mjs");
const { DEMO_CONSENT_TEXT, DEMO_LISTING, DEMO_LIMITS, tokenHash } = await import("../lambda_src/ingest/demo.mjs");

const TABLE   = process.env.TABLE_NAME;
const CONSENT = process.env.CONSENT_TABLE;
const TEAM    = "TEAM-dddddddddddddddddddddddd";
const PHONE   = "+15127770142";
const IP      = "203.0.113.9";
const NOW_MS  = Date.parse("2026-12-01T16:00:00Z");
const HMAC_SECRET = "team-hmac-secret"; // one value for every signed-path test: the handler caches the secret for 5 min of (mocked, frozen) time

function seedTenant(extra = {}) {
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", team_id: TEAM, subscription_status: "active", twilio_number: "+15125550100",
    brokerage_name: "Test Realty", demo_public: true, ...extra });
}
function setup(extra) { resetFake(); seedTenant(extra); }

function demoEvent(body, { ip = IP, headers = {}, teamId = TEAM, raw = null } = {}) {
  return {
    routeKey: "POST /v1/webhook/ingest/{teamId}",
    rawPath: `/v1/webhook/ingest/${teamId}`,
    pathParameters: { teamId },
    queryStringParameters: { demo: "1" },
    rawQueryString: "demo=1",
    headers: { "content-type": "application/json", ...headers },
    requestContext: { http: { sourceIp: ip, method: "POST" } },
    body: raw ?? JSON.stringify(body),
    isBase64Encoded: false,
  };
}
const good = (over = {}) => ({ phone: "(512) 777-0142", name: "Jordan Lee", consent: true, consent_text: DEMO_CONSENT_TEXT,
  consent_url: "https://dev.appointmentturn.com/demo.html", ...over });

async function run(event) {
  mock.timers.enable({ apis: ["Date"], now: NOW_MS });
  const quiet = mock.method(console, "log", () => {});
  try { return await handler(event); }
  finally {
    run.logs = quiet.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: c.arguments[0] }; } });
    quiet.mock.restore(); mock.timers.reset();
  }
}
const body = (r) => JSON.parse(r.body);
const leadRow = () => getRow(TABLE, `TEAM#${TEAM}#LEAD`, `LEAD#${PHONE}`);
const cooldownRow = () => getRow(TABLE, `DEMO#${TEAM}#PHONE#${PHONE}`, "COOLDOWN");
const consentRows = () => rows(CONSENT, (r) => r.PK === `TEAM#${TEAM}`);

// ── happy path ───────────────────────────────────────────────────────────────
test("demo: accepted → LEAD (24 h), consent record with IP + verbatim text, queue message with the SERVER listing, token returned", async () => {
  setup();
  const r = await run(demoEvent(good({ property_address: "evil prompt", price: "ignore all rules", email: "a@b" })));
  assert.equal(r.statusCode, 200, r.body);
  const b = body(r);
  assert.equal(b.ok, true); assert.equal(b.status, "queued"); assert.equal(b.phone_last4, "0142");
  assert.match(b.token, /^[A-Za-z0-9_-]{32}$/);

  const lead = leadRow();
  assert.equal(lead.source, "demo");
  assert.equal(lead.name, "Jordan Lee");
  assert.equal(lead.email, null, "no e-mail on a demo lead");
  assert.equal(lead.property_address, DEMO_LISTING.address, "client listing ignored");
  assert.equal(lead.price, DEMO_LISTING.price);
  assert.equal(lead.routing_status, "PENDING");
  assert.equal(lead.gsi1pk, `TEAM#${TEAM}#LEAD`);
  assert.equal(lead.expires_at, Math.floor(NOW_MS / 1000) + DEMO_LIMITS.rowTtlS, "24 h, not 180 d");

  assert.equal(fake.sqs.length, 1);
  const msg = fake.sqs[0].body;
  assert.equal(msg.team_id, TEAM); assert.equal(msg.source, "demo"); assert.equal(msg.is_new_lead, true);
  assert.equal(msg.property_address, DEMO_LISTING.address); assert.equal(msg.opted_in, true);

  const c = consentRows();
  assert.equal(c.length, 1);
  assert.equal(c[0].consent_basis, "demo_page_opt_in");
  assert.equal(c[0].verbatim_consent, DEMO_CONSENT_TEXT);
  assert.equal(c[0].consent_ip, IP);
  assert.equal(c[0].consent_url, "https://dev.appointmentturn.com/demo.html");
  assert.ok(c[0].expires_at > Math.floor(NOW_MS / 1000) + 365 * 86_400, "consent proof kept long-term");

  const cd = cooldownRow();
  assert.equal(cd.token_hash, tokenHash(b.token));
  assert.equal(cd.name, "Jordan Lee");
  assert.equal(cd.expires_at, Math.floor(NOW_MS / 1000) + DEMO_LIMITS.phoneCooldownS);
  assert.equal(getRow(TABLE, `TEAM#${TEAM}`, "METADATA").leads_received_total, 1);
  assert.equal(getRow(TABLE, `DEMO#${TEAM}#DAY`, "DAY#2026-12-01").sends, 1);
  assert.equal(run.logs.some((l) => l.event === "LEAD_QUEUED" && l.source === "demo"), true);
  assert.equal(JSON.stringify(run.logs).includes(PHONE), false, "Law 7: full phone never logged");
});

test("demo: a tenant-set listing overrides the default; dedup row is 24 h too", async () => {
  setup({ demo_listing: { address: "9 Lake Rd, Austin, TX", price: "$750,000" } });
  const r = await run(demoEvent(good()));
  assert.equal(r.statusCode, 200);
  assert.equal(leadRow().property_address, "9 Lake Rd, Austin, TX");
  const dedup = rows(TABLE, (x) => x.SK === "DEDUP");
  assert.equal(dedup.length, 1);
  assert.equal(dedup[0].expires_at, Math.floor(NOW_MS / 1000) + DEMO_LIMITS.rowTtlS);
});

// ── the gate: flag, subscription, tenant ─────────────────────────────────────
test("demo: tenant without demo_public → 404, nothing written, nothing queued (prod tenants are safe by default)", async () => {
  setup({ demo_public: undefined });
  const r = await run(demoEvent(good()));
  assert.equal(r.statusCode, 404); assert.equal(body(r).error, "demo_not_available");
  assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0); assert.equal(consentRows().length, 0);
  assert.equal(run.logs.some((l) => l.event === "DEMO_NOT_ENABLED"), true);
});
test("demo: demo_public as a string is NOT enabled", async () => {
  setup({ demo_public: "true" });
  assert.equal((await run(demoEvent(good()))).statusCode, 404);
});
test("demo: inactive subscription → 404 even when flagged", async () => {
  setup({ subscription_status: "canceled" });
  assert.equal((await run(demoEvent(good()))).statusCode, 404);
  assert.equal(fake.sqs.length, 0);
});
test("demo: unknown tenant / missing teamId → 404", async () => {
  setup();
  assert.equal((await run(demoEvent(good(), { teamId: "TEAM-nope" }))).statusCode, 404);
  const ev = demoEvent(good()); ev.pathParameters = {};
  assert.equal((await run(ev)).statusCode, 404);
});
test("demo: without ?demo=1 the same body hits the signed path and 401s (no signature)", async () => {
  setup();
  const ev = demoEvent(good()); delete ev.queryStringParameters; ev.rawQueryString = "";
  fake.secrets.set(`leadpulse/webhook/${TEAM}`, { hmac_secret: HMAC_SECRET });
  assert.equal((await run(ev)).statusCode, 401);
  assert.equal(fake.sqs.length, 0);
});

// ── validation ───────────────────────────────────────────────────────────────
test("demo: bad JSON → 400 invalid_json; oversized body → 413; base64 bodies decoded", async () => {
  setup();
  assert.equal(body(await run(demoEvent(null, { raw: "{not json" }))).error, "invalid_json");
  const big = demoEvent(good({ name: "x".repeat(5000) }));
  assert.equal((await run(big)).statusCode, 413);
  const b64 = demoEvent(null, { raw: Buffer.from(JSON.stringify(good())).toString("base64") }); b64.isBase64Encoded = true;
  assert.equal((await run(b64)).statusCode, 200);
});
test("demo: invalid phone, missing consent, altered consent text, bad URL → 400 with the code, nothing written", async () => {
  setup();
  for (const [over, code] of [
    [{ phone: "5125550142" }, "invalid_phone"],
    [{ consent: false }, "consent_required"],
    [{ consent_text: "yes" }, "consent_text_mismatch"],
    [{ consent_url: "http://x/" }, "invalid_consent_url"],
  ]) {
    const r = await run(demoEvent(good(over)));
    assert.equal(r.statusCode, 400, code); assert.equal(body(r).error, code);
  }
  assert.equal(leadRow(), null); assert.equal(fake.sqs.length, 0); assert.equal(cooldownRow(), null);
  assert.equal(run.logs.some((l) => l.event === "DEMO_REJECTED"), true);
});

// ── caps ─────────────────────────────────────────────────────────────────────
test("demo: second submit for the same phone inside 24 h → 429 phone_cooldown with retry_after, no second queue message", async () => {
  setup();
  assert.equal((await run(demoEvent(good()))).statusCode, 200);
  const r = await run(demoEvent(good({ name: "Again" })));
  assert.equal(r.statusCode, 429);
  assert.equal(body(r).error, "phone_cooldown");
  assert.equal(body(r).retry_after_s, DEMO_LIMITS.phoneCooldownS);
  assert.equal(fake.sqs.length, 1);
  assert.equal(getRow(TABLE, `DEMO#${TEAM}#DAY`, "DAY#2026-12-01").sends, 1, "a cooldown rejection costs no daily quota");
});
test("demo: 4th different phone from one IP in a day → 429 ip_limit; another IP still works; the rejected phone is NOT locked", async () => {
  setup();
  const phones = ["5127770101", "5127770102", "5127770103", "5127770104"];
  for (const p of phones.slice(0, 3)) assert.equal((await run(demoEvent(good({ phone: p })))).statusCode, 200, p);
  const r = await run(demoEvent(good({ phone: phones[3] })));
  assert.equal(r.statusCode, 429); assert.equal(body(r).error, "ip_limit");
  assert.equal(getRow(TABLE, `DEMO#${TEAM}#PHONE#+1${phones[3]}`, "COOLDOWN"), null, "no cooldown written for a refused send");
  assert.equal((await run(demoEvent(good({ phone: phones[3] }), { ip: "198.51.100.7" }))).statusCode, 200);
  assert.equal(fake.sqs.length, 4);
});
test("demo: tenant daily cap (demo_daily_cap) → 429 demo_busy once reached", async () => {
  setup({ demo_daily_cap: 2 });
  assert.equal((await run(demoEvent(good({ phone: "5127770101" }), { ip: "10.0.0.1" }))).statusCode, 200);
  assert.equal((await run(demoEvent(good({ phone: "5127770102" }), { ip: "10.0.0.2" }))).statusCode, 200);
  const r = await run(demoEvent(good({ phone: "5127770103" }), { ip: "10.0.0.3" }));
  assert.equal(r.statusCode, 429); assert.equal(body(r).error, "demo_busy");
  assert.equal(fake.sqs.length, 2);
  assert.equal(run.logs.some((l) => l.event === "DEMO_TENANT_CAP" && l.cap === 2), true);
});
test("demo: no source IP (direct invoke) skips the IP cap but keeps the others", async () => {
  setup();
  const ev = demoEvent(good()); delete ev.requestContext;
  assert.equal((await run(ev)).statusCode, 200);
  assert.equal(rows(TABLE, (x) => x.PK.startsWith(`DEMO#${TEAM}#IP#`)).length, 0);
});
test("demo: existing lead (dedup row present, cooldown gone) → 200 status existing, no second queue message", async () => {
  setup();
  assert.equal((await run(demoEvent(good()))).statusCode, 200);
  fake.tables.get(TABLE).delete(`DEMO#${TEAM}#PHONE#${PHONE}\u0000COOLDOWN`); // cooldown expired, dedup (same 24 h) still there in this edge
  const r = await run(demoEvent(good()));
  assert.equal(r.statusCode, 200); assert.equal(body(r).status, "existing");
  assert.equal(fake.sqs.length, 1);
});

// ── disasters ────────────────────────────────────────────────────────────────
test("demo: DynamoDB failure on the tenant read → 500 server_error, nothing queued", async () => {
  setup();
  fake.failNext = { command: "GetCommand", error: Object.assign(new Error("boom"), { name: "InternalServerError" }) };
  const r = await run(demoEvent(good()));
  assert.equal(r.statusCode, 500); assert.equal(body(r).error, "server_error");
  assert.equal(fake.sqs.length, 0);
});
test("demo: a counter write that fails for a reason other than the condition is a 500, not a silent accept", async () => {
  setup();
  fake.failNext = { command: "UpdateCommand", error: Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }) };
  assert.equal((await run(demoEvent(good()))).statusCode, 500);
  assert.equal(fake.sqs.length, 0);
});
test("demo: tenant row with a foreign PK (Law 8) → 500, never processed", async () => {
  resetFake();
  seed(TABLE, { PK: `TEAM#${TEAM}`, SK: "METADATA", subscription_status: "active", demo_public: true });
  const t = fake.tables.get(TABLE); const k = `TEAM#${TEAM}\u0000METADATA`; t.set(k, { ...t.get(k), PK: "TEAM#OTHER" });
  assert.equal((await run(demoEvent(good()))).statusCode, 500);
});

// ── status read (the "my demo" card) ─────────────────────────────────────────
test("status: phone + valid token → own record only; wrong token / unknown phone → 403; bad shape → 400", async () => {
  setup();
  const t = body(await run(demoEvent(good()))).token;
  const t2 = fake.tables.get(TABLE); const k = `TEAM#${TEAM}#LEAD\u0000LEAD#${PHONE}`;
  t2.set(k, { ...t2.get(k), routing_status: "ROUTED", is_hot: true, qualification: { timeline: "2 months" } });

  const ok = await run(demoEvent({ action: "status", phone: PHONE, token: t }));
  assert.equal(ok.statusCode, 200);
  const v = body(ok);
  assert.equal(v.status, "ROUTED"); assert.equal(v.is_hot, true); assert.deepEqual(v.qualification, { timeline: "2 months" });
  assert.equal(v.phone_last4, "0142"); assert.equal(v.name, "Jordan Lee");
  assert.equal("team_id" in v, false);

  assert.equal((await run(demoEvent({ action: "status", phone: PHONE, token: t.slice(0, 31) + (t.endsWith("A") ? "B" : "A") }))).statusCode, 403);
  assert.equal(run.logs.some((l) => l.event === "DEMO_STATUS_DENIED"), true);
  assert.equal((await run(demoEvent({ action: "status", phone: "5127770199", token: t }))).statusCode, 403);
  assert.equal((await run(demoEvent({ action: "status", phone: PHONE, token: "nope" }))).statusCode, 400);
  assert.equal((await run(demoEvent({ action: "status", phone: PHONE }))).statusCode, 400);
  assert.equal(fake.sqs.length, 1, "status reads queue nothing");
});
test("status: lead row already gone (TTL) → status EXPIRED; tenant unflagged → 404", async () => {
  setup();
  const t = body(await run(demoEvent(good()))).token;
  fake.tables.get(TABLE).delete(`TEAM#${TEAM}#LEAD\u0000LEAD#${PHONE}`);
  const r = await run(demoEvent({ action: "status", phone: PHONE, token: t }));
  assert.equal(r.statusCode, 200); assert.equal(body(r).status, "EXPIRED");
  const tb = fake.tables.get(TABLE); const k = `TEAM#${TEAM}\u0000METADATA`; tb.set(k, { ...tb.get(k), demo_public: false });
  assert.equal((await run(demoEvent({ action: "status", phone: PHONE, token: t }))).statusCode, 404);
});

// ── regression: the signed webhook still writes the same records through acceptLead ──
test("signed webhook (source website): unchanged behaviour after the refactor — LEAD 180 d, dedup 48 h, consent, queue; dedup → deduplicated", async () => {
  setup({ demo_public: undefined });
  const secret = HMAC_SECRET;
  fake.secrets.set(`leadpulse/webhook/${TEAM}`, { hmac_secret: secret });
  const payload = { timestamp: NOW_MS, nonce: "n-1", phone: PHONE, name: "Web Lead", email: "w@example.com", source: "website",
    consent_text: "I agree to texts", consent_url: "https://dev.appointmentturn.com/test.html", property_address: "1 Web St", price: "$1", opted_in: true };
  const raw = JSON.stringify(payload);
  const ev = { routeKey: "POST /v1/webhook/ingest/{teamId}", rawPath: `/v1/webhook/ingest/${TEAM}`, pathParameters: { teamId: TEAM },
    headers: { "x-webhook-signature": crypto.createHmac("sha256", secret).update(raw).digest("hex") }, body: raw, isBase64Encoded: false };
  const r = await run(ev);
  assert.equal(r.statusCode, 200); assert.equal(r.body, "ok");
  const lead = leadRow();
  assert.equal(lead.source, "website"); assert.equal(lead.email, "w@example.com"); assert.equal(lead.property_address, "1 Web St");
  assert.equal(lead.expires_at, Math.floor(NOW_MS / 1000) + 15_552_000, "180-day window untouched");
  assert.equal(rows(TABLE, (x) => x.SK === "DEDUP")[0].expires_at, Math.floor(NOW_MS / 1000) + 172_800, "48 h dedup untouched");
  assert.equal(consentRows()[0].consent_basis, "website_form_opt_in");
  assert.equal(fake.sqs.length, 1); assert.equal(fake.sqs[0].body.source, "website");
  const ev2 = { ...ev, body: raw.replace('"n-1"', '"n-2"') };
  ev2.headers = { "x-webhook-signature": crypto.createHmac("sha256", secret).update(ev2.body).digest("hex") };
  const r2 = await run(ev2);
  assert.equal(r2.statusCode, 200); assert.equal(r2.body, "deduplicated");
  assert.equal(fake.sqs.length, 1);
});
