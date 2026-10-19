/**
 * Backend support for the Playwright suite (e2e/): an e2e-flagged Team checkout
 * provisions a SIMULATED tenant in non-prod — no Twilio number, no founder
 * slot, simulated registration — and the flag is inert in prod.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fake, resetFake, getRow } from "./_helpers/fake_aws_sdk.mjs";
import { twilioFake, resetTwilio } from "./_helpers/fake_twilio.mjs";
import { buildTenantMetadataItem, isE2ESession, signStripePayload } from "../lambda_src/stripe_webhook/verify.mjs";
import { activationState } from "../lambda_src/dashboard/activation.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.SECRET_STRIPE  = "leadpulse/test/stripe";
process.env.SECRET_TWILIO  = "leadpulse/test/twilio";
process.env.SECRET_JWT     = "leadpulse/test/jwt";
process.env.SECRET_RESEND  = "leadpulse/test/resend";
process.env.SECRET_COGNITO = "leadpulse/test/cognito";
process.env.APP_BASE_URL   = "https://app.test.invalid";
process.env.ENVIRONMENT    = "dev";

const { handler } = await import("../lambda_src/stripe_webhook/index.mjs");
const TABLE = process.env.TABLE_NAME;
const TEAM  = "TEAM-eeeeeeeeeeeeeeeeeeeeeeee";
const WHSEC = "whsec_e2e_test";
globalThis.fetch = async (url) => { if (String(url).includes("resend")) return { ok: true, status: 200, json: async () => ({ id: "mail" }) }; throw new Error(`unexpected fetch ${url}`); };

function setup() {
  resetFake(); resetTwilio();
  fake.secrets.set(process.env.SECRET_STRIPE, { webhook_signing_secret: WHSEC });
  fake.secrets.set(process.env.SECRET_TWILIO, { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret", messaging_service_sid: "MGshared" });
  fake.secrets.set(process.env.SECRET_JWT, { private_key: "jwt" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
}
const session = (over = {}) => ({ id: "cs_test_e2e", object: "checkout.session", mode: "subscription", payment_status: "paid", customer: "cus_e2e", subscription: "sub_e2e",
  customer_details: { email: "e2e@example.com", name: "E2E Broker" }, metadata: { team_id: TEAM, plan: "team", e2e: "true" }, ...over });
async function run(obj) {
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, type: "checkout.session.completed", created: 1_760_000_000, data: { object: obj } });
  const q = mock.method(console, "log", () => {}); const e = mock.method(console, "error", () => {});
  try { return await handler({ body: payload, headers: { "stripe-signature": signStripePayload(payload, WHSEC) } }); }
  finally { q.mock.restore(); e.mock.restore(); }
}

// ── pure ──────────────────────────────────────────────────────────────────────
test("isE2ESession: metadata.e2e='true' counts only outside prod", () => {
  assert.equal(isE2ESession(session(), "dev"), true);
  assert.equal(isE2ESession(session(), "staging"), true);
  assert.equal(isE2ESession(session(), "prod"), false);
  assert.equal(isE2ESession(session({ metadata: { team_id: TEAM, plan: "team" } }), "dev"), false);
  assert.equal(isE2ESession(session({ metadata: { team_id: TEAM, plan: "team", e2e: true } }), "dev"), false, "must be the string 'true' (Stripe metadata is strings)");
});
test("buildTenantMetadataItem: simulated + e2e only when the caller allows it", () => {
  const plain = buildTenantMetadataItem(session(), 1);
  assert.equal(plain.simulated, undefined); assert.equal(plain.e2e, undefined);
  const sim = buildTenantMetadataItem(session(), 1, { allowE2E: true });
  assert.equal(sim.simulated, true); assert.equal(sim.e2e, true); assert.equal(sim.subscription_status, "active"); assert.equal(sim.onboarding_complete, false);
  const notFlagged = buildTenantMetadataItem(session({ metadata: { team_id: TEAM, plan: "team" } }), 1, { allowE2E: true });
  assert.equal(notFlagged.simulated, undefined);
});
test("activation: a simulated tenant reads as FUB-connected; everything else still applies", () => {
  const team = { subscription_status: "active", onboarding_complete: true, simulated: true, fub_intake_sources: ["zillow"], a2p_status: "live", messaging_service_sid: "MGsim", twilio_number: "+15005550100" };
  const s = activationState({ team, agentsCount: 3, rules: { sources: ["zillow"], tags: [] }, registration: { status: "live" } });
  assert.equal(s.lead_texting_active, true);
  const s2 = activationState({ team: { ...team, a2p_status: undefined, messaging_service_sid: undefined }, agentsCount: 3, rules: { sources: ["zillow"], tags: [] }, registration: null });
  assert.equal(s2.lead_texting_active, false); assert.deepEqual(s2.missing, ["registration", "sender"]);
});

// ── webhook ───────────────────────────────────────────────────────────────────
test("dev: an e2e-flagged paid Team session provisions a SIMULATED tenant with no Twilio purchase and no founder slot", async () => {
  setup();
  const r = await run(session());
  assert.equal(r.body, "provisioned");
  const m = getRow(TABLE, `TEAM#${TEAM}`, "METADATA");
  assert.equal(m.simulated, true); assert.equal(m.e2e, true); assert.equal(m.subscription_status, "active");
  assert.equal(m.twilio_number, undefined, "no number bought");
  assert.equal(twilioFake.purchased.length, 0);
  assert.equal(twilioFake.constructed.length, 0, "Twilio client never constructed for an e2e tenant");
});
test("dev: an e2e-flagged session that is NOT paid still provisions nothing", async () => {
  setup();
  const r = await run(session({ payment_status: "unpaid" }));
  assert.equal(r.body, "not paid");
  assert.equal(getRow(TABLE, `TEAM#${TEAM}`, "METADATA"), null);
});
test("prod: the e2e flag is ignored — a normal tenant is provisioned; no number is bought at checkout (bought at registration approval since 2026-10-19)", async () => {
  setup();
  process.env.ENVIRONMENT = "prod";
  try {
    const r = await run(session());
    assert.equal(r.body, "provisioned");
    const m = getRow(TABLE, `TEAM#${TEAM}`, "METADATA");
    assert.equal(m.simulated, undefined); assert.equal(m.e2e, undefined);
    assert.equal(twilioFake.purchased.length, 0, "checkout buys no number for anyone; attach_number does, after approval");
    assert.equal(twilioFake.constructed.length, 0, "checkout never constructs a Twilio client");
  } finally { process.env.ENVIRONMENT = "dev"; }
});

// ── static contracts ─────────────────────────────────────────────────────────
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
test("checkout forwards the e2e flag only outside prod, into both metadata blocks", () => {
  const src = read("../lambda_src/checkout/index.mjs");
  assert.match(src, /const e2e = body\.e2e === true && process\.env\.ENVIRONMENT !== "prod";/);
  assert.equal((src.match(/\.\.\.\(e2e \? \{ e2e: "true" \} : \{\}\)/g) || []).length, 2, "session metadata + subscription_data.metadata");
});
test("dashboard registration: simulated tenants go live without Trust Hub, guarded by a conditional write on simulated=true", () => {
  const src = read("../lambda_src/dashboard/index.mjs");
  assert.match(src, /if \(team\.simulated === true\) \{[\s\S]*?A2P_REGISTRATION_SIMULATED/);
  assert.match(src, /ConditionExpression: "attribute_exists\(PK\) AND simulated = :sim"/);
  assert.ok(src.indexOf("A2P_REGISTRATION_SIMULATED") < src.indexOf("const secret = await getTwilioSecret();\n      const missing = missingSecretKeys(secret);"), "the simulated branch must come before the Twilio secret is read");
});
test("e2e suite files exist and hold no credentials", () => {
  for (const f of ["../../e2e/package.json", "../../e2e/playwright.config.mjs", "../../e2e/lib/env.mjs", "../../e2e/lib/api.mjs", "../../e2e/lib/stripe.mjs", "../../e2e/tests/dev/journey.spec.mjs", "../../e2e/tests/dev/access.spec.mjs", "../../e2e/tests/local/website.spec.mjs"]) {
    const src = read(f);
    assert.doesNotMatch(src, /Alma!|sk_live_|sk_test_[A-Za-z0-9]{8,}|password:\s*"(?!\$\{|E2e-)/, `${f} must not embed a credential`);
  }
  assert.match(read("../../e2e/lib/env.mjs"), /4242 4242 4242 4242/, "only Stripe's published test card");
  assert.match(read("../../e2e/lib/api.mjs"), /e2e: true/, "the journey buys through the e2e-flagged checkout");
});
