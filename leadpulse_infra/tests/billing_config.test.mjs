import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildBillingSummary, portalSessionForm, validateCrmConfig, CRM_TYPES,
} from "../lambda_src/dashboard/billing_config.mjs";

// KAN-65: the three previously routed-but-unhandled dashboard routes.

// ── GET /v1/billing summary ───────────────────────────────────────────────────
test("summary exposes billing fields but never Stripe IDs", () => {
  const s = buildBillingSummary({
    plan: "team", subscription_status: "active", max_agents: 10,
    founder: true, founder_number: 7, created_at: 1000,
    stripe_customer_id: "cus_123", stripe_subscription_id: "sub_456",
  });
  assert.deepEqual(s, {
    plan: "team", subscription_status: "active", max_agents: 10,
    founder: true, founder_number: 7, created_at: 1000, portal_available: true,
    billing_phase: null, trial_end: null,
  });
  assert.equal(JSON.stringify(s).includes("cus_123"), false);
  assert.equal(JSON.stringify(s).includes("sub_456"), false);
});
test("summary renders sane defaults for a sparse/legacy METADATA row", () => {
  assert.deepEqual(buildBillingSummary({}), {
    plan: "solo", subscription_status: "unknown", max_agents: 1,
    founder: false, founder_number: null, created_at: null, portal_available: false,
    billing_phase: null, trial_end: null,
  });
});
test("summary passes the trial billing fields through (2026-10-19 provisional trial) and nulls junk values", () => {
  const s = buildBillingSummary({ billing_phase: "provisional", trial_end: 1_800_000_000_000 });
  assert.equal(s.billing_phase, "provisional"); assert.equal(s.trial_end, 1_800_000_000_000);
  assert.equal(buildBillingSummary({ billing_phase: 7, trial_end: "soon" }).billing_phase, null);
  assert.equal(buildBillingSummary({ billing_phase: 7, trial_end: "soon" }).trial_end, null);
});
test("founder must be literal true — truthy strings don't count", () => {
  assert.equal(buildBillingSummary({ founder: "yes" }).founder, false);
});

// ── POST /v1/billing portal form ──────────────────────────────────────────────
test("portal form is correctly URL-encoded", () => {
  const f = portalSessionForm("cus_a1", "https://app.appointmentturn.com/dashboard");
  assert.equal(f, "customer=cus_a1&return_url=https%3A%2F%2Fapp.appointmentturn.com%2Fdashboard");
});
test("portal form refuses missing inputs (no half-formed Stripe calls)", () => {
  assert.throws(() => portalSessionForm("", "https://x"), /required/);
  assert.throws(() => portalSessionForm("cus_a", ""), /required/);
});

// ── PUT /v1/config/crm validation ─────────────────────────────────────────────
test("accepts exactly the adapter keys crm_sync dispatches on", () => {
  assert.deepEqual(CRM_TYPES, ["follow_up_boss", "sierra", "kvcore"]);
  for (const t of CRM_TYPES) {
    assert.deepEqual(validateCrmConfig({ crm_type: t }), { ok: true, crm_type: t });
  }
});
test("rejects unknown/missing/non-string crm_type with a helpful error", () => {
  for (const bad of [{}, { crm_type: "hubspot" }, { crm_type: 1 }, { crm_type: null }, null, undefined]) {
    const v = validateCrmConfig(bad);
    assert.equal(v.ok, false);
    assert.match(v.error, /follow_up_boss, sierra, kvcore/);
  }
});
