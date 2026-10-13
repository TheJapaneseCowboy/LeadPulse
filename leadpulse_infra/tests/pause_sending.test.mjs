import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PAUSE_TOOL, PAUSE_ENVIRONMENTS, REASON_MAX_LEN, ALLOWED_SUBSCRIPTION_STATES,
  parsePauseValue, parsePauseArgs, validatePauseChange, currentPauseState, effectivePauseReason,
  pauseAuditEntry, pauseUpdateParams, pauseReadbackMatches, pauseRollbackCommand,
} from "../lambda_src/ai/sending_pause.mjs";
import { ALLOWED_SUBSCRIPTION_STATES as PROVIDER_STATES } from "../lambda_src/ai/sms_provider.mjs";

// Pure helpers behind tooling_test_scripts/pause_sending.mjs (the operator
// emergency stop). No AWS here: argument validation, update params, audit
// entry, readback and rollback text.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// ── value + argv parsing ────────────────────────────────────────────────────
test("parsePauseValue: on/off (trimmed, case-insensitive) only", () => {
  assert.deepEqual(parsePauseValue("on"), { ok: true, paused: true });
  assert.deepEqual(parsePauseValue("off"), { ok: true, paused: false });
  assert.deepEqual(parsePauseValue(" ON "), { ok: true, paused: true });
  for (const bad of ["true", "false", "1", "0", "yes", "", "   ", "pause", null, undefined, 1, true, ["on"]]) {
    const r = parsePauseValue(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.error, /expected "on" or "off"/);
  }
});
test("parsePauseArgs: flags take the next token, one bare on|off token, --apply boolean", () => {
  const r = parsePauseArgs(["--env", "dev", "--team", "T1", "--actor", "karoly", "--reason", "carrier complaint", "on", "--apply"]);
  assert.deepEqual(r, { ok: true, args: { env: "dev", team: "T1", actor: "karoly", reason: "carrier complaint", value: "on", apply: true } });
  const dry = parsePauseArgs(["off", "--env", "prod", "--team", "T2"]);
  assert.equal(dry.ok, true);
  assert.equal(dry.args.apply, false);
  assert.equal(dry.args.value, "off");
  assert.equal(dry.args.actor, undefined);
  assert.equal(dry.args.reason, undefined);
  assert.deepEqual(parsePauseArgs([]), { ok: true, args: { env: undefined, team: undefined, actor: undefined, reason: undefined, value: undefined, apply: false } });
});
test("parsePauseArgs: unknown flag, a second bare token and a trailing valueless flag are errors", () => {
  const unknown = parsePauseArgs(["--env", "dev", "--team", "T1", "--force", "on"]);
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.includes("--force")));
  const twice = parsePauseArgs(["on", "off"]);
  assert.equal(twice.ok, false);
  assert.ok(twice.errors.some((e) => e.includes('"off"')));
  const dangling = parsePauseArgs(["on", "--env", "dev", "--team"]);
  assert.equal(dangling.ok, true);
  assert.equal(dangling.args.team, "");                 // missing value → empty, rejected by validatePauseChange
});

// ── validation ──────────────────────────────────────────────────────────────
const GOOD = { env: "dev", team: "T1", value: "on", actor: "karoly", reason: "stop until reviewed", apply: true };
test("validatePauseChange: valid on and off, dry run and apply", () => {
  const on = validatePauseChange(GOOD);
  assert.deepEqual(on, { ok: true, change: { env: "dev", teamId: "T1", paused: true, actor: "karoly", reason: "stop until reviewed", apply: true } });
  const off = validatePauseChange({ ...GOOD, value: "off", env: "prod" });
  assert.equal(off.ok, true);
  assert.equal(off.change.paused, false);
  assert.equal(off.change.env, "prod");
  const dry = validatePauseChange({ env: "dev", team: " T1 ", value: "on" });   // no actor/reason needed on a dry run
  assert.equal(dry.ok, true);
  assert.equal(dry.change.apply, false);
  assert.equal(dry.change.teamId, "T1");
  assert.equal(dry.change.actor, "");
  assert.deepEqual([...PAUSE_ENVIRONMENTS], ["dev", "prod"]);
});
test("validatePauseChange: invalid value, bad env, missing team; every error reported, not just the first", () => {
  const r = validatePauseChange({ env: "staging", team: "", value: "maybe", apply: false });
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 3);
  assert.ok(r.errors.some((e) => e.includes("--env")));
  assert.ok(r.errors.some((e) => e.includes("--team")));
  assert.ok(r.errors.some((e) => e.includes('"on" or "off"')));
  assert.equal(validatePauseChange({ ...GOOD, env: undefined }).ok, false);
  assert.equal(validatePauseChange({ ...GOOD, env: "DEV" }).ok, false);
  assert.equal(validatePauseChange({ ...GOOD, team: null }).ok, false);
  assert.equal(validatePauseChange({ ...GOOD, team: 42 }).ok, false);
  assert.equal(validatePauseChange({ ...GOOD, value: undefined }).ok, false);
  assert.equal(validatePauseChange({ ...GOOD, value: "true" }).ok, false);
  assert.equal(validatePauseChange().ok, false);
});
test("validatePauseChange: --apply requires actor and reason; blank ones do not count; over-long reason rejected", () => {
  const noActor = validatePauseChange({ ...GOOD, actor: undefined });
  assert.equal(noActor.ok, false);
  assert.deepEqual(noActor.errors, ["--actor is required with --apply"]);
  const blankActor = validatePauseChange({ ...GOOD, actor: "   " });
  assert.equal(blankActor.ok, false);
  const noReason = validatePauseChange({ ...GOOD, reason: "" });
  assert.equal(noReason.ok, false);
  assert.deepEqual(noReason.errors, ["--reason is required with --apply"]);
  const blankReason = validatePauseChange({ ...GOOD, reason: " \t " });
  assert.equal(blankReason.ok, false);
  const both = validatePauseChange({ ...GOOD, actor: "", reason: "" });
  assert.equal(both.ok, false);
  assert.equal(both.errors.length, 2);
  const long = validatePauseChange({ ...GOOD, reason: "r".repeat(REASON_MAX_LEN + 1) });
  assert.equal(long.ok, false);
  assert.equal(validatePauseChange({ ...GOOD, reason: "r".repeat(REASON_MAX_LEN) }).ok, true);
  // Dry run: the same missing actor/reason is fine.
  assert.equal(validatePauseChange({ ...GOOD, actor: "", reason: "", apply: false }).ok, true);
});

// ── current + effective state ───────────────────────────────────────────────
test("currentPauseState: only the literal boolean counts; tolerates missing team", () => {
  assert.deepEqual(currentPauseState({ sending_paused: true }), { sending_paused: true });
  assert.deepEqual(currentPauseState({ sending_paused: false }), { sending_paused: false });
  assert.deepEqual(currentPauseState({ sending_paused: "true" }), { sending_paused: false });
  assert.deepEqual(currentPauseState({}), { sending_paused: false });
  assert.deepEqual(currentPauseState(null), { sending_paused: false });
  assert.deepEqual(currentPauseState(undefined), { sending_paused: false });
});
test("effectivePauseReason: 'off' on an inactive subscription still blocks; 'on' always blocks; live + off allows", () => {
  assert.equal(effectivePauseReason({ subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100" }, true), "sending_paused");
  assert.equal(effectivePauseReason({ subscription_status: "active", a2p_status: "live", messaging_service_sid: "MGteam", twilio_number: "+15125550100", sending_paused: true }, false), null);
  assert.equal(effectivePauseReason({ subscription_status: "past_due", sending_paused: true }, false), "subscription_inactive");
  assert.equal(effectivePauseReason({}, false), "subscription_inactive");
  assert.equal(effectivePauseReason(null, false), "subscription_inactive");
  assert.equal(effectivePauseReason(null, true), "sending_paused");
});
test("the allowed subscription states re-exported for the tool are the provider's own frozen constant", () => {
  assert.equal(ALLOWED_SUBSCRIPTION_STATES, PROVIDER_STATES);
  assert.deepEqual([...ALLOWED_SUBSCRIPTION_STATES], ["active"]);
});

// ── audit entry ─────────────────────────────────────────────────────────────
const BEFORE = { sending_paused: false };
const AFTER = { sending_paused: true };
test("pauseAuditEntry: actor/env/tenant/time/before/after/reason/tool, nothing else", () => {
  const e = pauseAuditEntry({ actor: "karoly", environment: "dev", teamId: "T1", reason: "  carrier complaint  ", before: BEFORE, after: AFTER, nowMs: 1_000_000 });
  assert.deepEqual(Object.keys(e).sort(), ["actor", "after", "at", "at_ms", "before", "environment", "reason", "team_id", "tool"]);
  assert.equal(e.at, new Date(1_000_000).toISOString());
  assert.equal(e.at_ms, 1_000_000);
  assert.equal(e.actor, "karoly");
  assert.equal(e.environment, "dev");
  assert.equal(e.team_id, "T1");
  assert.equal(e.reason, "carrier complaint");
  assert.deepEqual(e.before, BEFORE);
  assert.deepEqual(e.after, AFTER);
  assert.notEqual(e.before, BEFORE); // copied, not aliased
  assert.equal(e.tool, PAUSE_TOOL);
  assert.equal(e.tool, "pause_sending");
  assert.equal(typeof pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "r", before: BEFORE, after: AFTER }).at_ms, "number");
});
test("pauseAuditEntry: requires actor, environment, teamId, non-empty reason and boolean before/after; caps reason", () => {
  assert.throws(() => pauseAuditEntry({ environment: "dev", teamId: "T", reason: "r", before: BEFORE, after: AFTER }), /actor/);
  assert.throws(() => pauseAuditEntry({ actor: "a", teamId: "T", reason: "r", before: BEFORE, after: AFTER }), /environment/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", reason: "r", before: BEFORE, after: AFTER }), /teamId/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "", before: BEFORE, after: AFTER }), /reason/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "  ", before: BEFORE, after: AFTER }), /reason/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "r", before: {}, after: AFTER }), /boolean/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "r", before: BEFORE, after: { sending_paused: "true" } }), /boolean/);
  assert.throws(() => pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "r", before: BEFORE }), /boolean/);
  assert.throws(() => pauseAuditEntry());
  const long = pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T", reason: "x".repeat(500), before: BEFORE, after: AFTER });
  assert.equal(long.reason.length, REASON_MAX_LEN);
});

// ── update params ───────────────────────────────────────────────────────────
test("pauseUpdateParams: SETs the flag, appends the audit entry, attribute_exists(PK) so it never creates a tenant", () => {
  const audit = pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T1", reason: "r", before: BEFORE, after: AFTER, nowMs: 5 });
  const p = pauseUpdateParams({ tableName: "leadpulse-dev-master", teamId: "T1", paused: true, audit, nowMs: 42 });
  assert.equal(p.TableName, "leadpulse-dev-master");
  assert.deepEqual(p.Key, { PK: "TEAM#T1", SK: "METADATA" });
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.equal(p.ReturnValues, "ALL_NEW");
  assert.match(p.UpdateExpression, /^SET sending_paused = :p, updated_at = :now, sending_pause_audit = list_append\(if_not_exists\(sending_pause_audit, :empty\), :entry\)$/);
  assert.deepEqual(p.ExpressionAttributeValues, { ":p": true, ":now": 42, ":empty": [], ":entry": [audit] });
  // Touches no other tenant field.
  assert.equal(/subscription_status|twilio_number|simulated|fub_/.test(p.UpdateExpression), false);
  assert.equal(pauseUpdateParams({ tableName: "t", teamId: "T1", paused: false, audit }).ExpressionAttributeValues[":p"], false);
});
test("pauseUpdateParams: refuses missing table/team, non-boolean flag, missing audit", () => {
  const audit = pauseAuditEntry({ actor: "a", environment: "dev", teamId: "T1", reason: "r", before: BEFORE, after: AFTER });
  assert.throws(() => pauseUpdateParams({ teamId: "T1", paused: true, audit }), /tableName/);
  assert.throws(() => pauseUpdateParams({ tableName: "t", paused: true, audit }), /teamId/);
  assert.throws(() => pauseUpdateParams({ tableName: "t", teamId: "T1", paused: "on", audit }), /boolean/);
  assert.throws(() => pauseUpdateParams({ tableName: "t", teamId: "T1", paused: undefined, audit }), /boolean/);
  assert.throws(() => pauseUpdateParams({ tableName: "t", teamId: "T1", paused: true }), /audit/);
  assert.throws(() => pauseUpdateParams());
});

// ── readback + rollback ─────────────────────────────────────────────────────
test("pauseReadbackMatches: exact boolean match only; mismatch, string flag, missing item all fail", () => {
  assert.equal(pauseReadbackMatches({ sending_paused: true }, true), true);
  assert.equal(pauseReadbackMatches({ sending_paused: false }, false), true);
  assert.equal(pauseReadbackMatches({ sending_paused: true }, false), false);
  assert.equal(pauseReadbackMatches({ sending_paused: false }, true), false);
  assert.equal(pauseReadbackMatches({ sending_paused: "true" }, true), false);
  assert.equal(pauseReadbackMatches({}, false), false);          // attribute absent ≠ written false
  assert.equal(pauseReadbackMatches(null, true), false);
  assert.equal(pauseReadbackMatches(undefined, false), false);
  assert.equal(pauseReadbackMatches({ sending_paused: true }, "true"), false);
});
test("pauseRollbackCommand: restores `before` with the same tool, actor and --apply", () => {
  assert.equal(
    pauseRollbackCommand({ environment: "dev", teamId: "T1", before: { sending_paused: false }, actor: "karoly" }),
    'node ../tooling_test_scripts/pause_sending.mjs --env dev --team T1 --actor karoly --reason "rollback" off --apply',
  );
  assert.equal(
    pauseRollbackCommand({ environment: "prod", teamId: "T2", before: { sending_paused: true }, actor: "ops" }),
    'node ../tooling_test_scripts/pause_sending.mjs --env prod --team T2 --actor ops --reason "rollback" on --apply',
  );
  assert.match(pauseRollbackCommand({ environment: "dev", teamId: "T1", before: {} }), / --actor <actor> .* off --apply$/);
  // The rollback text parses back into a valid, applicable change.
  const argv = pauseRollbackCommand({ environment: "dev", teamId: "T1", before: { sending_paused: true }, actor: "ops" })
    .replace(/^node \S+ /, "").replace('"rollback"', "rollback").split(" ");
  const parsed = parsePauseArgs(argv);
  assert.equal(parsed.ok, true);
  const v = validatePauseChange({ ...parsed.args });
  assert.equal(v.ok, true);
  assert.equal(v.change.paused, true);
  assert.equal(v.change.apply, true);
});

// ── wiring contracts ────────────────────────────────────────────────────────
test("the operator script imports only the pure helpers and never writes without attribute_exists(PK)", () => {
  const src = read("../../tooling_test_scripts/pause_sending.mjs");
  assert.ok(src.includes('from "../leadpulse_infra/lambda_src/ai/sending_pause.mjs"'));
  assert.ok(src.includes("new UpdateCommand(pauseUpdateParams("), "update must go through pauseUpdateParams");
  assert.equal((src.match(/new UpdateCommand\(/g) ?? []).length, 1, "exactly one write");
  assert.equal(src.includes("PutCommand"), false, "the tool never creates a tenant");
  assert.ok(src.includes("this tool never creates one"));
  assert.ok(src.includes("pauseReadbackMatches(persisted, paused)"));
  assert.ok(src.includes("pauseRollbackCommand("));
  assert.ok(src.includes("DRY RUN"));
});
test("the pure helper module is dependency-free (sms_provider only) and no Lambda imports it", () => {
  const src = read("../lambda_src/ai/sending_pause.mjs");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./sms_provider.mjs"]);
  for (const rel of [
    "../lambda_src/ai/index.mjs", "../lambda_src/routing/index.mjs", "../lambda_src/escalation/index.mjs",
    "../lambda_src/nurture/index.mjs", "../lambda_src/conversation/outbox_flush/index.mjs",
    "../lambda_src/onboarding/index.mjs", "../lambda_src/missed_call/index.mjs", "../lambda_src/simulator/index.mjs",
  ]) assert.equal(read(rel).includes("sending_pause"), false, `${rel} must not import the operator helpers`);
});
