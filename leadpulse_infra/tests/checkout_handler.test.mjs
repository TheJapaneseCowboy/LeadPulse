/**
 * Checkout Lambda — handler level, on the offline harness (fake AWS SDK +
 * fake Stripe). Every answer the public checkout page can receive from
 * POST /v1/checkout/session, with the price guard's failure paths first:
 * on dev (2026-12-01) a failing price lookup answered 500 "Cannot access
 * 'log' before initialization" instead of 503 price_misconfigured, because
 * the guard logged through a `const log` declared further down the function.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake } from "./_helpers/fake_aws_sdk.mjs";
import { stripeFake, resetStripe } from "./_helpers/fake_stripe.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME           = "leadpulse-test-master";
process.env.SECRET_STRIPE        = "leadpulse/test/stripe";
process.env.SECRET_STRIPE_PRICES = "leadpulse/test/stripe/prices";
process.env.SECRET_GA4           = "leadpulse/test/ga4";
process.env.SECRET_JWT           = "leadpulse/test/jwt";
process.env.ENVIRONMENT          = "dev";
process.env.APP_BASE_URL         = "https://app.test.invalid";
process.env.MARKETING_BASE_URL   = "https://test.invalid";
delete process.env.CHECKOUT_PAUSED;

const { handler } = await import("../lambda_src/checkout/index.mjs");
globalThis.fetch = async () => ({ ok: true, status: 204, text: async () => "" });

const PRICES = { PRICE_SOLO: "price_solo_test", PRICE_TEAM: "price_team_test", PRICE_BROKERAGE: "price_brokerage_test" };
const price = (id, cents, over = {}) => ({ id, object: "price", active: true, type: "recurring", recurring: { interval: "month", interval_count: 1 }, currency: "usd", unit_amount: cents, livemode: false, ...over });

function setup({ prices = PRICES, seedPrices = true, key = "sk_test_123" } = {}) {
  resetFake(); resetStripe();
  fake.secrets.set(process.env.SECRET_STRIPE, { secret_key: key });
  fake.secrets.set(process.env.SECRET_STRIPE_PRICES, prices);
  fake.secrets.set(process.env.SECRET_GA4, {});
  if (seedPrices) {
    stripeFake.prices.set(PRICES.PRICE_SOLO, price(PRICES.PRICE_SOLO, 14_900));
    stripeFake.prices.set(PRICES.PRICE_TEAM, price(PRICES.PRICE_TEAM, 49_700));
    stripeFake.prices.set(PRICES.PRICE_BROKERAGE, price(PRICES.PRICE_BROKERAGE, 149_700));
  }
}
const event = (body) => ({ requestContext: { http: { method: "POST" } }, body: JSON.stringify(body) });
async function run(body) {
  const quiet = mock.method(console, "log", () => {});
  const quietErr = mock.method(console, "error", () => {});
  try { return await handler(event(body)); }
  finally {
    run.logs = quiet.mock.calls.map((c) => { try { return JSON.parse(c.arguments[0]); } catch { return { raw: c.arguments[0] }; } });
    run.errors = quietErr.mock.calls.map((c) => c.arguments.join(" "));
    quiet.mock.restore(); quietErr.mock.restore();
  }
}
const parse = (r) => JSON.parse(r.body);

// The handler caches the Stripe client and the prices secret after its first
// call (module state), so every case below sees the full PRICES map that the
// first invocation loaded. The one case that needs a different prices secret
// runs last, in its own module instance (see the bottom of this file).
test("price lookup fails at Stripe (no such price / wrong account or mode) → 503 price_misconfigured, PRICE_LOOKUP_FAILED logged, never a 500", async () => {
  setup({ seedPrices: false });
  for (const plan of ["solo", "team"]) {
    const r = await run({ plan });
    assert.equal(r.statusCode, 503, `${plan}: ${r.body}`);
    assert.equal(parse(r).error, "price_misconfigured");
    assert.equal(run.logs.some((l) => l.event === "PRICE_LOOKUP_FAILED" && l.plan === plan), true, "diagnostic log line");
    assert.equal(run.errors.some((e) => /before initialization/.test(e)), false);
  }
});

test("price validation fails (Team not $497) → 503 price_misconfigured with the reason, PRICE_MISCONFIGURED logged", async () => {
  setup();
  stripeFake.prices.set(PRICES.PRICE_TEAM, price(PRICES.PRICE_TEAM, 69_700));
  const r = await run({ plan: "team" });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(parse(r), { error: "price_misconfigured", reason: "price_amount" });
  assert.equal(run.logs.some((l) => l.event === "PRICE_MISCONFIGURED" && l.reason === "price_amount"), true);
});

test("price in the other Stripe mode than the key → 503 price_mode", async () => {
  setup();
  stripeFake.prices.set(PRICES.PRICE_SOLO, price(PRICES.PRICE_SOLO, 14_900, { livemode: true }));
  const r = await run({ plan: "solo" });
  assert.equal(r.statusCode, 503);
  assert.equal(parse(r).reason, "price_mode");
});

test("unknown plan → 400; OPTIONS → 200; malformed body → 500 (never a session)", async () => {
  setup();
  assert.equal((await run({ plan: "enterprise" })).statusCode, 400);
  assert.equal((await handler({ requestContext: { http: { method: "OPTIONS" } } })).statusCode, 200);
  const quiet = mock.method(console, "error", () => {});
  try { assert.equal((await handler({ requestContext: { http: { method: "POST" } }, body: "{nope" })).statusCode, 500); }
  finally { quiet.mock.restore(); }
  assert.equal(stripeFake.calls.some((c) => c.op === "sessions.create"), false);
});

test("happy path: Solo and Team each open a session with the configured price and the provisional trial; url returned", async () => {
  setup();
  for (const [plan, id] of [["solo", PRICES.PRICE_SOLO], ["team", PRICES.PRICE_TEAM]]) {
    const r = await run({ plan, user_email: "buyer@example.com" });
    assert.equal(r.statusCode, 200, `${plan}: ${r.body}`);
    const b = parse(r);
    assert.match(b.url, /^https:\/\/checkout\.stripe\.test\/cs_fake_/);
    const create = stripeFake.calls.filter((c) => c.op === "sessions.create").at(-1).params;
    assert.deepEqual(create.line_items, [{ price: id, quantity: 1 }]);
    assert.equal(create.mode, "subscription");
    assert.equal(typeof create.subscription_data?.trial_period_days, "number");
    assert.equal(create.metadata.plan, plan);
  }
});

test("kill switch: CHECKOUT_PAUSED=true → 503 checkout_paused before anything else", async () => {
  setup();
  process.env.CHECKOUT_PAUSED = "true";
  try {
    const r = await run({ plan: "team" });
    assert.equal(r.statusCode, 503);
    assert.equal(parse(r).error, "checkout_paused");
  } finally { delete process.env.CHECKOUT_PAUSED; }
});

test("price key missing from the prices secret → 500 'Price ID not configured', no Stripe call", async () => {
  // Fresh module instance: the cached prices secret from the cases above
  // would otherwise hide the missing key.
  setup({ prices: { PRICE_TEAM: PRICES.PRICE_TEAM } });
  const { handler: fresh } = await import(`../lambda_src/checkout/index.mjs?instance=${Date.now()}`);
  const quiet = mock.method(console, "log", () => {});
  const quietErr = mock.method(console, "error", () => {});
  let r;
  try { r = await fresh(event({ plan: "solo" })); }
  finally { quiet.mock.restore(); quietErr.mock.restore(); }
  assert.equal(r.statusCode, 500);
  assert.match(parse(r).error, /Price ID not configured for plan: solo/);
  assert.equal(stripeFake.calls.some((c) => c.op === "prices.retrieve"), false);
});

test("source guard: `log` is declared before the price guard uses it", () => {
  const src = readFileSyncSrc();
  const decl = src.indexOf("const log = (level, ev, data)");
  const firstUse = src.indexOf('log("ERROR", "PRICE_LOOKUP_FAILED"');
  assert.ok(decl > -1 && firstUse > -1);
  assert.ok(decl < firstUse, "log must be declared before PRICE_LOOKUP_FAILED is logged");
});
import { readFileSync } from "node:fs";
function readFileSyncSrc() { return readFileSync(new URL("../lambda_src/checkout/index.mjs", import.meta.url), "utf8"); }
