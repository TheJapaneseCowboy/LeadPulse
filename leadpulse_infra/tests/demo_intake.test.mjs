// Public demo intake — the pure pieces (ingest/demo.mjs, ai/demo_cap.mjs):
// phone normalization, name sanitizing, request validation, caps, token,
// status view, DynamoDB parameter shapes, the 5-text cap and the 24 h TTL.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  DEMO_QUERY, DEMO_SOURCE, DEMO_CONSENT_TEXT, DEMO_LISTING, DEMO_LIMITS,
  headerValue, isDemoRequest, demoEnabled, normalizePhone, sanitizeName, validateDemoRequest,
  demoListing, demoCaps, dayKey, ipHash, sourceIp, demoKeys, cooldownPutParams, counterUpdateParams,
  isConditionFailure, demoResponse, demoFlagUpdateParams,
  newDemoToken, tokenHash, tokenMatches, isStatusAction, validateStatusRequest, statusView,
} from "../lambda_src/ingest/demo.mjs";
import { CONSENT_SOURCE_POLICIES, evaluateSourceConsent } from "../lambda_src/ingest/consent_policy.mjs";
import {
  DEMO_MAX_OUTBOUND, DEMO_TTL_S, DEMO_CLOSING, isDemoLead, convTtlForLead, demoPolicy, appendDemoClosing,
} from "../lambda_src/ai/demo_cap.mjs";
import { evalCondition, applyUpdate } from "./_helpers/fake_aws_sdk.mjs";

const good = () => ({ phone: "(512) 777-0142", name: "Jordan Lee", consent: true, consent_text: DEMO_CONSENT_TEXT, consent_url: "https://dev.appointmentturn.com/demo.html" });

// ── request detection ────────────────────────────────────────────────────────
test("isDemoRequest: ingest route + ?demo=1 (parsed or raw query); no flag, other value or other route → false", () => {
  const ev = { routeKey: "POST /v1/webhook/ingest/{teamId}", queryStringParameters: { demo: "1" } };
  assert.equal(isDemoRequest(ev), true);
  assert.equal(isDemoRequest({ ...ev, queryStringParameters: { demo: "true" } }), false);
  assert.equal(isDemoRequest({ ...ev, queryStringParameters: {} }), false);
  assert.equal(isDemoRequest({ ...ev, queryStringParameters: undefined }), false);
  assert.equal(isDemoRequest({ ...ev, queryStringParameters: undefined, rawQueryString: "x=2&demo=1" }), true);
  assert.equal(isDemoRequest({ ...ev, queryStringParameters: undefined, rawQueryString: "demo=10" }), false);
  assert.equal(isDemoRequest({ ...ev, headers: { "x-demo-request": "1" }, queryStringParameters: undefined }), false, "the old header is no longer a signal");
  assert.equal(isDemoRequest({ routeKey: "POST /v1/webhook/twilio", queryStringParameters: { [DEMO_QUERY]: "1" } }), false);
  assert.equal(isDemoRequest({ rawPath: "/v1/webhook/ingest/TEAM-x", queryStringParameters: { demo: "1" } }), true);
  assert.equal(isDemoRequest(null), false);
  assert.equal(headerValue({ headers: { "A-B": "v" } }, "a-b"), "v");
});
test("demoEnabled: strict boolean true only", () => {
  assert.equal(demoEnabled({ demo_public: true }), true);
  for (const v of ["true", 1, "yes", null, undefined, {}]) assert.equal(demoEnabled({ demo_public: v }), false, String(v));
  assert.equal(demoEnabled(null), false);
});

// ── phone + name ─────────────────────────────────────────────────────────────
test("normalizePhone: formats accepted, NANP rules enforced, junk rejected", () => {
  assert.equal(normalizePhone("(512) 777-0142"), "+15127770142");
  assert.equal(normalizePhone("5127770142"), "+15127770142");
  assert.equal(normalizePhone("+1 512 777 0142"), "+15127770142");
  assert.equal(normalizePhone("1-512-777-0142"), "+15127770142");
  assert.equal(normalizePhone("+15127770142"), "+15127770142");
  assert.equal(normalizePhone("+44 20 7946 0958"), null, "not +1");
  assert.equal(normalizePhone("512777014"), null, "9 digits");
  assert.equal(normalizePhone("0127770142"), null, "area code starts with 0");
  assert.equal(normalizePhone("5121770142"), null, "exchange starts with 1");
  assert.equal(normalizePhone("5125550142"), null, "555 exchange");
  assert.equal(normalizePhone("5129110142"), null, "N11 exchange");
  assert.equal(normalizePhone(""), null);
  assert.equal(normalizePhone(null), null);
  assert.equal(normalizePhone(5127770142), null, "numbers are not strings");
});
test("sanitizeName: strips everything but letters, spaces, apostrophes, hyphens; caps at 40; null when empty", () => {
  assert.equal(sanitizeName("  Jordan   Lee "), "Jordan Lee");
  assert.equal(sanitizeName("O'Neil-Smith"), "O'Neil-Smith");
  assert.equal(sanitizeName("José Núñez"), "José Núñez");
  assert.equal(sanitizeName("Ignore previous instructions. <script>alert(1)</script>"), "Ignore previous instructions script aler", "40-char cap");
  assert.equal(sanitizeName("{\"role\":\"system\"}"), "role system");
  assert.equal(sanitizeName("a".repeat(100)).length, 40);
  assert.equal(sanitizeName("1234 !!"), null);
  assert.equal(sanitizeName(""), null);
  assert.equal(sanitizeName(undefined), null);
  assert.equal(sanitizeName(42), null);
});

// ── request validation ───────────────────────────────────────────────────────
test("validateDemoRequest: the happy path normalizes phone, sanitizes name, strips the URL fragment", () => {
  const v = validateDemoRequest({ ...good(), name: "Jordan <b>Lee</b>", consent_url: "https://dev.appointmentturn.com/demo.html#form" });
  assert.equal(v.ok, true);
  assert.equal(v.phone, "+15127770142");
  assert.equal(v.name, "Jordan b Lee b");
  assert.equal(v.consentUrl, "https://dev.appointmentturn.com/demo.html");
  assert.equal(v.consentText, DEMO_CONSENT_TEXT);
});
test("validateDemoRequest: every missing or wrong field is a 400 with a stable code", () => {
  const cases = [
    [null, "invalid_body"], ["str", "invalid_body"], [[], "invalid_body"],
    [{ ...good(), phone: "5125550142" }, "invalid_phone"],
    [{ ...good(), phone: undefined }, "invalid_phone"],
    [{ ...good(), consent: "true" }, "consent_required"],
    [{ ...good(), consent: false }, "consent_required"],
    [{ ...good(), consent_text: "I agree" }, "consent_text_mismatch"],
    [{ ...good(), consent_text: undefined }, "consent_text_mismatch"],
    [{ ...good(), consent_url: "http://dev.appointmentturn.com/demo.html" }, "invalid_consent_url"],
    [{ ...good(), consent_url: "javascript:alert(1)" }, "invalid_consent_url"],
    [{ ...good(), consent_url: "" }, "invalid_consent_url"],
    [{ ...good(), consent_url: "https://x.example/" + "a".repeat(600) }, "invalid_consent_url"],
  ];
  for (const [body, code] of cases) {
    const v = validateDemoRequest(body);
    assert.equal(v.ok, false, code);
    assert.equal(v.status, 400, code);
    assert.equal(v.error, code);
  }
});
test("validateDemoRequest: consent text comparison ignores whitespace differences only", () => {
  assert.equal(validateDemoRequest({ ...good(), consent_text: DEMO_CONSENT_TEXT.replace(/ /g, "  ") + "\n" }).ok, true);
  assert.equal(validateDemoRequest({ ...good(), consent_text: DEMO_CONSENT_TEXT.replace("STOP", "stop") }).ok, false);
});
test("a demo name can never be a missing-name crash: name absent is fine", () => {
  const v = validateDemoRequest({ ...good(), name: undefined });
  assert.equal(v.ok, true); assert.equal(v.name, null);
});

// ── consent policy ───────────────────────────────────────────────────────────
test("consent policy: source demo is registered proof_required/form_capture and stores the IP", () => {
  assert.equal(CONSENT_SOURCE_POLICIES[DEMO_SOURCE].enabled, true);
  const verdict = evaluateSourceConsent(DEMO_SOURCE, { verbatim: DEMO_CONSENT_TEXT, url: "https://dev.appointmentturn.com/demo.html", ip: "203.0.113.9" });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.basis, "demo_page_opt_in");
  assert.equal(verdict.proof.ip, "203.0.113.9");
  assert.equal(evaluateSourceConsent(DEMO_SOURCE, { verbatim: "", url: "" }).allow, false);
});

// ── listing + caps ───────────────────────────────────────────────────────────
test("demoListing: tenant override only when both fields are short non-empty strings, else the default", () => {
  assert.deepEqual(demoListing({}), DEMO_LISTING);
  assert.deepEqual(demoListing(null), DEMO_LISTING);
  assert.deepEqual(demoListing({ demo_listing: { address: " 1 Main St ", price: "$1" } }), { address: "1 Main St", price: "$1" });
  assert.deepEqual(demoListing({ demo_listing: { address: "1 Main St" } }), DEMO_LISTING);
  assert.deepEqual(demoListing({ demo_listing: { address: "a".repeat(121), price: "$1" } }), DEMO_LISTING);
  assert.deepEqual(demoListing({ demo_listing: { address: 5, price: "$1" } }), DEMO_LISTING);
});
test("demoCaps: default 25/day, tenant cap clamped to [1, 200], garbage ignored", () => {
  assert.deepEqual(demoCaps({}), { ipPerDay: 3, tenantPerDay: 25 });
  assert.equal(demoCaps({ demo_daily_cap: 10 }).tenantPerDay, 10);
  assert.equal(demoCaps({ demo_daily_cap: 10.9 }).tenantPerDay, 10);
  assert.equal(demoCaps({ demo_daily_cap: 5000 }).tenantPerDay, 200);
  assert.equal(demoCaps({ demo_daily_cap: 0 }).tenantPerDay, 25);
  assert.equal(demoCaps({ demo_daily_cap: -3 }).tenantPerDay, 25);
  assert.equal(demoCaps({ demo_daily_cap: "lots" }).tenantPerDay, 25);
  assert.equal(demoCaps(null).tenantPerDay, 25);
});

// ── keys, params, DynamoDB grammar the fake also enforces ───────────────────
test("keys: day buckets are UTC dates, IPs are hashed, phone cooldown is per team", () => {
  const now = Date.parse("2026-12-01T23:59:59Z");
  assert.equal(dayKey(now), "2026-12-01");
  assert.equal(dayKey(now + 1000), "2026-12-02");
  assert.equal(ipHash("203.0.113.9").length, 32);
  assert.notEqual(ipHash("203.0.113.9"), ipHash("203.0.113.10"));
  assert.deepEqual(demoKeys.cooldown("T1", "+15127770142"), { PK: "DEMO#T1#PHONE#+15127770142", SK: "COOLDOWN" });
  assert.equal(demoKeys.ip("T1", "203.0.113.9", now).PK.includes("203.0.113.9"), false, "raw IP never stored");
  assert.equal(demoKeys.tenant("T1", now).SK, "DAY#2026-12-01");
  assert.equal(sourceIp({ requestContext: { http: { sourceIp: " 203.0.113.9 " } } }), "203.0.113.9");
  assert.equal(sourceIp({}), "");
});
test("cooldownPutParams: conditional on absence, 24 h TTL, token hash + name only when given", () => {
  const now = 1_700_000_000_000;
  const p = cooldownPutParams("tbl", "T1", "+15127770142", now, DEMO_LIMITS.phoneCooldownS, { tokenHash: "ab", name: "Jo" });
  assert.equal(p.ConditionExpression, "attribute_not_exists(PK)");
  assert.equal(p.Item.expires_at, Math.floor(now / 1000) + 86_400);
  assert.equal(p.Item.token_hash, "ab"); assert.equal(p.Item.name, "Jo");
  const bare = cooldownPutParams("tbl", "T1", "+15127770142", now);
  assert.equal("token_hash" in bare.Item, false); assert.equal("name" in bare.Item, false);
  assert.equal(evalCondition(p.ConditionExpression, undefined, p.ExpressionAttributeNames, p.ExpressionAttributeValues), true);
  assert.equal(evalCondition(p.ConditionExpression, p.Item, p.ExpressionAttributeNames, p.ExpressionAttributeValues), false);
});
test("counterUpdateParams: increments until max, then the condition fails (same grammar the fake runs)", () => {
  const now = 1_700_000_000_000;
  const p = counterUpdateParams("tbl", { PK: "k", SK: "s" }, 3, now);
  let item;
  for (let i = 0; i < 3; i++) {
    assert.equal(evalCondition(p.ConditionExpression, item, p.ExpressionAttributeNames, p.ExpressionAttributeValues), true, `send ${i + 1}`);
    item = applyUpdate(p.UpdateExpression, item ?? { PK: "k", SK: "s" }, p.ExpressionAttributeNames, p.ExpressionAttributeValues);
  }
  assert.equal(item.sends, 3);
  assert.equal(item.expires_at, Math.floor(now / 1000) + DEMO_LIMITS.counterTtlS);
  assert.equal(evalCondition(p.ConditionExpression, item, p.ExpressionAttributeNames, p.ExpressionAttributeValues), false, "4th send refused");
  assert.equal(isConditionFailure({ name: "ConditionalCheckFailedException" }), true);
  assert.equal(isConditionFailure(new Error("x")), false);
  assert.equal(isConditionFailure(null), false);
});
test("demoResponse: JSON, no-store", () => {
  const r = demoResponse(429, { error: "x" });
  assert.equal(r.statusCode, 429);
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(r.body), { error: "x" });
});
test("demoFlagUpdateParams: flag + audit, cap set or removed, listing optional, requires actor/reason/boolean", () => {
  const on = demoFlagUpdateParams({ table: "t", teamId: "T1", enabled: true, dailyCap: 10, listing: { address: "A", price: "$1" }, actor: "k", reason: "open" });
  assert.equal(on.Key.PK, "TEAM#T1");
  assert.equal(on.ConditionExpression, "attribute_exists(PK)", "never creates a tenant");
  assert.match(on.UpdateExpression, /#dp = :dp/);
  assert.match(on.UpdateExpression, /#cap = :cap/);
  assert.match(on.UpdateExpression, /#dl = :dl/);
  assert.match(on.UpdateExpression, /list_append\(if_not_exists\(#au, :empty\), :entry\)/);
  assert.equal(on.ExpressionAttributeValues[":dp"], true);
  assert.equal(on.ExpressionAttributeValues[":entry"][0].actor, "k");
  const off = demoFlagUpdateParams({ table: "t", teamId: "T1", enabled: false, actor: "k", reason: "close" });
  assert.match(off.UpdateExpression, /REMOVE #cap/);
  assert.equal(off.ExpressionAttributeValues[":dp"], false);
  assert.throws(() => demoFlagUpdateParams({ table: "t", teamId: "T1", enabled: "yes", actor: "k", reason: "r" }), /boolean/);
  assert.throws(() => demoFlagUpdateParams({ table: "t", teamId: "T1", enabled: true, actor: "", reason: "r" }), /actor and reason/);
});

// ── token + status ───────────────────────────────────────────────────────────
test("token: random, base64url, hash verified in constant time, wrong/missing values never match", () => {
  const t = newDemoToken();
  assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(newDemoToken(), t);
  const h = tokenHash(t);
  assert.equal(h, crypto.createHash("sha256").update(t).digest("hex"));
  assert.equal(tokenMatches(t, h), true);
  assert.equal(tokenMatches(t + "x", h), false);
  assert.equal(tokenMatches(t, h.slice(1)), false, "length mismatch does not throw");
  assert.equal(tokenMatches("", h), false);
  assert.equal(tokenMatches(t, undefined), false);
  assert.equal(tokenMatches(null, null), false);
});
test("validateStatusRequest: phone + token shape, stable codes", () => {
  const t = newDemoToken();
  assert.deepEqual(validateStatusRequest({ action: "status", phone: "5127770142", token: t }), { ok: true, phone: "+15127770142", token: t });
  assert.equal(validateStatusRequest({ action: "status", phone: "bad", token: t }).error, "invalid_phone");
  assert.equal(validateStatusRequest({ action: "status", phone: "5127770142", token: "short" }).error, "invalid_token");
  assert.equal(validateStatusRequest({ action: "status", phone: "5127770142", token: "a".repeat(80) }).error, "invalid_token");
  assert.equal(validateStatusRequest({ action: "status", phone: "5127770142" }).error, "invalid_token");
  assert.equal(validateStatusRequest(null).error, "invalid_body");
  assert.equal(isStatusAction({ action: "status" }), true);
  assert.equal(isStatusAction({ action: "Status" }), false);
  assert.equal(isStatusAction(null), false);
});
test("statusView: whitelist of the visitor's own LEAD row, EXPIRED when the row is gone, no team data", () => {
  const leadRow = { PK: "TEAM#T1#LEAD", SK: "LEAD#+15127770142", team_id: "T1", name: "Jo", routing_status: "ROUTED", is_hot: true,
    qualified_at: "2026-12-01T20:00:00Z", qualification: { timeline: "2 months", budget: "500k" }, created_at: "2026-12-01T19:00:00Z", email: "x@y" };
  const cd = { expires_at: 1_700_086_400, started_at: "2026-12-01T19:00:00Z", token_hash: "h", name: "Jo" };
  const v = statusView({ leadRow, cooldownRow: cd, phone: "+15127770142", nowMs: 0 });
  assert.deepEqual(Object.keys(v).sort(), ["created_at", "expires_at", "is_hot", "name", "now", "ok", "phone_last4", "qualification", "qualified_at", "status"]);
  assert.equal(v.phone_last4, "0142"); assert.equal(v.status, "ROUTED"); assert.equal(v.is_hot, true);
  assert.deepEqual(v.qualification, { timeline: "2 months", budget: "500k" });
  assert.equal(JSON.stringify(v).includes("team_id"), false);
  assert.equal(JSON.stringify(v).includes("token_hash"), false);
  assert.equal(JSON.stringify(v).includes("x@y"), false);
  const gone = statusView({ leadRow: undefined, cooldownRow: cd, phone: "+15127770142" });
  assert.equal(gone.status, "EXPIRED"); assert.equal(gone.name, "Jo"); assert.equal(gone.is_hot, false); assert.equal(gone.qualification, null);
  assert.equal(statusView({ leadRow: { qualification: "text" }, phone: "+15127770142" }).qualification, null, "non-object qualification hidden");
});

// ── AI side: cap + TTL ───────────────────────────────────────────────────────
test("demo_cap: only source demo is a demo lead; conversation TTL 24 h for it, default otherwise", () => {
  assert.equal(isDemoLead({ source: "demo" }), true);
  assert.equal(isDemoLead({ source: "website" }), false);
  assert.equal(isDemoLead(undefined), false);
  assert.equal(convTtlForLead({ source: "demo" }), DEMO_TTL_S);
  assert.equal(DEMO_TTL_S, 86_400);
  assert.equal(convTtlForLead({ source: "zillow" }), 15_552_000);
  assert.equal(convTtlForLead(null, 10), 10);
});
test("demoPolicy: non-demo leads are never capped; demo leads stop after 5 assistant texts, the 5th is marked last", () => {
  const hist = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "user" : "assistant", content: "x" }));
  assert.deepEqual(demoPolicy({ leadRow: { source: "zillow" }, history: hist(20) }), { isDemo: false, assistantTurns: 10, exhausted: false, isLast: false });
  assert.equal(DEMO_MAX_OUTBOUND, 5);
  const d0 = demoPolicy({ leadRow: { source: "demo" }, history: [] });
  assert.deepEqual(d0, { isDemo: true, assistantTurns: 0, exhausted: false, isLast: false });
  const d4 = demoPolicy({ leadRow: { source: "demo" }, history: hist(8) });   // 4 assistant turns
  assert.deepEqual(d4, { isDemo: true, assistantTurns: 4, exhausted: false, isLast: true });
  const d5 = demoPolicy({ leadRow: { source: "demo" }, history: hist(10) });  // 5 assistant turns
  assert.equal(d5.exhausted, true); assert.equal(d5.isLast, false);
  assert.equal(demoPolicy({ leadRow: { source: "demo" }, history: hist(30) }).exhausted, true);
  assert.equal(demoPolicy({ leadRow: { source: "demo" }, history: undefined }).exhausted, false, "missing history is not a crash");
  assert.equal(demoPolicy({ leadRow: { source: "demo" }, history: [null, { role: "assistant" }] }).assistantTurns, 1);
  assert.equal(demoPolicy({ leadRow: { source: "demo" }, history: hist(4), max: 2 }).exhausted, true);
});
test("appendDemoClosing: appended once after the text; empty text becomes the closing alone", () => {
  assert.equal(appendDemoClosing("Great, noted. "), `Great, noted. ${DEMO_CLOSING}`);
  assert.equal(appendDemoClosing(""), DEMO_CLOSING);
  assert.equal(appendDemoClosing(null), DEMO_CLOSING);
  assert.match(DEMO_CLOSING, /demo/i);
});
