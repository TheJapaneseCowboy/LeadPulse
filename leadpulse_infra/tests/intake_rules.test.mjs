import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_SUBSCRIPTION_STATES, isTenantActive, validateRuleList, validateIntakeRules,
  currentRules, diffRules, intakeAuditEntry, intakeRulesUpdateParams, readbackMatches, rollbackCommand,
} from "../lambda_src/fub_lead_worker/intake_rules.mjs";

// ── tenant liveness (fail closed) ───────────────────────────────────────────
test("isTenantActive: only the product's live state passes", () => {
  assert.deepEqual([...ALLOWED_SUBSCRIPTION_STATES], ["active"]);
  assert.equal(isTenantActive({ subscription_status: "active" }), true);
});
test("isTenantActive: missing, null, empty, other states and no team all fail closed", () => {
  for (const team of [
    undefined, null, {}, { subscription_status: null }, { subscription_status: "" },
    { subscription_status: "canceled" }, { subscription_status: "past_due" }, { subscription_status: "trialing" },
    { subscription_status: "ACTIVE" }, { subscription_status: 1 }, { subscription_status: ["active"] },
  ]) assert.equal(isTenantActive(team), false, JSON.stringify(team));
});
test("isTenantActive: an explicit allowed list is honoured (commercial decision made in one place)", () => {
  assert.equal(isTenantActive({ subscription_status: "trialing" }, ["active", "trialing"]), true);
});

// ── validation ──────────────────────────────────────────────────────────────
test("validateRuleList: normalizes, dedupes, keeps order; null → empty", () => {
  assert.deepEqual(validateRuleList([" Zillow ", "zillow", "Realtor.com", "Web Form"]), { ok: true, values: ["zillow", "realtor.com", "web form"] });
  assert.deepEqual(validateRuleList(null), { ok: true, values: [] });
  assert.deepEqual(validateRuleList([]), { ok: true, values: [] });
});
test("validateRuleList: rejects wildcards, empties, non-strings, bad characters, over-long, non-list", () => {
  assert.equal(validateRuleList(["*"]).ok, false);
  assert.equal(validateRuleList(["zil*"]).ok, false);
  assert.equal(validateRuleList([""]).ok, false);
  assert.equal(validateRuleList(["  "]).ok, false);
  assert.equal(validateRuleList([42]).ok, false);
  assert.equal(validateRuleList(["<script>"]).ok, false);
  assert.equal(validateRuleList(["a".repeat(81)]).ok, false);
  assert.equal(validateRuleList("zillow").ok, false);
  const many = validateRuleList(Array.from({ length: 51 }, (_, i) => `s${i}`));
  assert.equal(many.ok, false);
});
test("validateIntakeRules: both lists; collects every error; empty both is valid (intake disabled)", () => {
  assert.deepEqual(validateIntakeRules({ sources: ["Zillow"], tags: ["Inbound"] }), { ok: true, rules: { sources: ["zillow"], tags: ["inbound"] } });
  const bad = validateIntakeRules({ sources: ["*"], tags: [""] });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 2);
  assert.deepEqual(validateIntakeRules({ sources: [], tags: [] }), { ok: true, rules: { sources: [], tags: [] } });
  assert.deepEqual(validateIntakeRules({}), { ok: true, rules: { sources: [], tags: [] } });
});

// ── current rules + diff ────────────────────────────────────────────────────
test("currentRules: reads the METADATA fields the gate reads; tolerates absence and junk", () => {
  assert.deepEqual(currentRules({ fub_intake_sources: ["Zillow"], fub_intake_tags: ["X"] }), { sources: ["zillow"], tags: ["x"] });
  assert.deepEqual(currentRules({}), { sources: [], tags: [] });
  assert.deepEqual(currentRules(null), { sources: [], tags: [] });
  assert.deepEqual(currentRules({ fub_intake_sources: "zillow" }), { sources: [], tags: [] });
});
test("diffRules: added/removed per list; unchanged detection", () => {
  const d = diffRules({ sources: ["zillow"], tags: ["a"] }, { sources: ["zillow", "website"], tags: [] });
  assert.equal(d.changed, true);
  assert.deepEqual(d.added, { sources: ["website"], tags: [] });
  assert.deepEqual(d.removed, { sources: [], tags: ["a"] });
  assert.equal(diffRules({ sources: ["zillow"], tags: [] }, { sources: ["zillow"], tags: [] }).changed, false);
  assert.equal(diffRules({ sources: ["a", "b"], tags: [] }, { sources: ["b", "a"], tags: [] }).changed, true); // order is part of the record
});

// ── audit entry ─────────────────────────────────────────────────────────────
const BEFORE = { sources: [], tags: [] };
const AFTER = { sources: ["zillow"], tags: ["inbound"] };
test("intakeAuditEntry: actor/env/tenant/time/before/after/reason, nothing else", () => {
  const e = intakeAuditEntry({ actor: "karoly", environment: "dev", teamId: "T1", reason: "pilot", before: BEFORE, after: AFTER, nowMs: 1_000_000 });
  assert.deepEqual(Object.keys(e).sort(), ["actor", "after", "at", "at_ms", "before", "environment", "reason", "team_id", "tool"]);
  assert.equal(e.at, new Date(1_000_000).toISOString());
  assert.deepEqual(e.before, BEFORE);
  assert.deepEqual(e.after, AFTER);
  assert.notEqual(e.after, AFTER); // copied, not aliased
});
test("intakeAuditEntry: requires actor, environment, teamId and a non-empty reason; caps reason length", () => {
  assert.throws(() => intakeAuditEntry({ environment: "dev", teamId: "T", reason: "r", before: BEFORE, after: AFTER }));
  assert.throws(() => intakeAuditEntry({ actor: "a", teamId: "T", reason: "r", before: BEFORE, after: AFTER }));
  assert.throws(() => intakeAuditEntry({ actor: "a", environment: "dev", reason: "r", before: BEFORE, after: AFTER }));
  assert.throws(() => intakeAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "   ", before: BEFORE, after: AFTER }));
  const e = intakeAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "x".repeat(400), before: BEFORE, after: AFTER });
  assert.equal(e.reason.length, 300);
});

// ── update params ───────────────────────────────────────────────────────────
test("intakeRulesUpdateParams: sets exactly the two lists + updated_at, appends audit, never creates", () => {
  const audit = intakeAuditEntry({ actor: "a", environment: "dev", teamId: "T1", reason: "r", before: BEFORE, after: AFTER, nowMs: 5 });
  const p = intakeRulesUpdateParams({ tableName: "tbl", teamId: "T1", rules: AFTER, audit, nowMs: 7 });
  assert.deepEqual(p.Key, { PK: "TEAM#T1", SK: "METADATA" });
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.match(p.UpdateExpression, /^SET fub_intake_sources = :src, fub_intake_tags = :tags, updated_at = :now, fub_intake_audit = list_append\(if_not_exists\(fub_intake_audit, :empty\), :entry\)$/);
  assert.deepEqual(p.ExpressionAttributeValues[":src"], ["zillow"]);
  assert.deepEqual(p.ExpressionAttributeValues[":tags"], ["inbound"]);
  assert.deepEqual(p.ExpressionAttributeValues[":entry"], [audit]);
  assert.deepEqual(p.ExpressionAttributeValues[":empty"], []);
  assert.equal(p.ExpressionAttributeValues[":now"], 7);
  assert.equal(p.ReturnValues, "ALL_NEW");
  // no other tenant attribute is named in the expression
  const named = [...p.UpdateExpression.matchAll(/([a-z_]+) =/g)].map((m) => m[1]);
  assert.deepEqual(named, ["fub_intake_sources", "fub_intake_tags", "updated_at", "fub_intake_audit"]);
});
test("intakeRulesUpdateParams: refuses missing table/team, unvalidated rules, missing audit", () => {
  const audit = intakeAuditEntry({ actor: "a", environment: "dev", teamId: "T1", reason: "r", before: BEFORE, after: AFTER });
  assert.throws(() => intakeRulesUpdateParams({ teamId: "T1", rules: AFTER, audit }));
  assert.throws(() => intakeRulesUpdateParams({ tableName: "t", rules: AFTER, audit }));
  assert.throws(() => intakeRulesUpdateParams({ tableName: "t", teamId: "T1", rules: { sources: "zillow" }, audit }));
  assert.throws(() => intakeRulesUpdateParams({ tableName: "t", teamId: "T1", rules: AFTER }));
});

// ── readback + rollback ─────────────────────────────────────────────────────
test("readbackMatches: exact lists only", () => {
  assert.equal(readbackMatches({ fub_intake_sources: ["zillow"], fub_intake_tags: ["inbound"] }, AFTER), true);
  assert.equal(readbackMatches({ fub_intake_sources: ["zillow"], fub_intake_tags: [] }, AFTER), false);
  assert.equal(readbackMatches({}, AFTER), false);
  assert.equal(readbackMatches(undefined, { sources: [], tags: [] }), true); // empty-empty is a match
});
test("rollbackCommand: restores the BEFORE lists with --apply; empty lists render as \"\"", () => {
  const c = rollbackCommand({ environment: "dev", teamId: "T1", before: { sources: ["zillow", "web form"], tags: [] }, actor: "karoly" });
  assert.match(c, /--env dev --team T1 --sources "zillow","web form" --tags "" --actor karoly --reason "rollback" --apply$/);
});
