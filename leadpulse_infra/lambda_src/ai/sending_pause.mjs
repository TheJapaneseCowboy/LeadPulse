/**
 * Pure emergency-stop helpers — node builtins only, unit-tested
 * (tests/pause_sending.test.mjs). Used by the operator tool
 * tooling_test_scripts/pause_sending.mjs; no Lambda imports this file.
 *
 * The flag it manages, METADATA.sending_paused, is read at send time by
 * sms_provider.mjs (same directory; byte-copied into every sender): a tenant
 * with `sending_paused === true` gets the `paused` route and no carrier call.
 * Everything here is the audited way to flip that flag: argument validation,
 * the DynamoDB update params (flag + an appended audit entry, never creating a
 * tenant row), the readback comparison and the rollback command. The audit
 * entry carries actor / environment / tenant / time / before / after / reason
 * only — no credentials, no lead data.
 */
import { ALLOWED_SUBSCRIPTION_STATES, pauseReason } from "./sms_provider.mjs";

export const PAUSE_TOOL = "pause_sending";
export const PAUSE_VALUES = Object.freeze({ on: true, off: false });
export const PAUSE_ENVIRONMENTS = Object.freeze(["dev", "prod"]);
export const REASON_MAX_LEN = 300;

/** "on" → true, "off" → false (trimmed, case-insensitive); anything else is an error. */
export function parsePauseValue(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!(v in PAUSE_VALUES)) return { ok: false, error: `expected "on" or "off", got ${JSON.stringify(value ?? null)}` };
  return { ok: true, paused: PAUSE_VALUES[v] };
}

/**
 * argv (after node + script) → { env, team, actor, reason, value, apply }.
 * Flags take the next token as their value; the single bare token is the
 * on|off value. Unknown flags and a second bare token are errors.
 */
export function parsePauseArgs(argv = []) {
  const out = { env: undefined, team: undefined, actor: undefined, reason: undefined, value: undefined, apply: false };
  const errors = [];
  const takesValue = { env: "env", team: "team", actor: "actor", reason: "reason" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") { out.apply = true; continue; }
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (!(name in takesValue)) { errors.push(`unknown flag ${a}`); continue; }
      out[takesValue[name]] = argv[i + 1] ?? "";
      i++;
      continue;
    }
    if (out.value !== undefined) { errors.push(`unexpected argument ${JSON.stringify(a)}`); continue; }
    out.value = a;
  }
  return errors.length ? { ok: false, errors, args: out } : { ok: true, args: out };
}

/**
 * Validate one pause change. actor + reason are required only when `apply` is
 * set, mirroring set_intake_rules (a dry run needs neither).
 * Returns { ok: true, change: { env, teamId, paused, actor, reason, apply } }
 * or { ok: false, errors }.
 */
export function validatePauseChange({ env, team, value, actor, reason, apply = false } = {}) {
  const errors = [];
  if (!PAUSE_ENVIRONMENTS.includes(env)) errors.push(`--env must be one of ${PAUSE_ENVIRONMENTS.join("|")}`);
  const teamId = typeof team === "string" ? team.trim() : "";
  if (!teamId) errors.push("--team is required");
  const v = parsePauseValue(value);
  if (!v.ok) errors.push(v.error);
  const actorStr  = typeof actor  === "string" ? actor.trim()  : "";
  const reasonStr = typeof reason === "string" ? reason.trim() : "";
  if (apply && !actorStr)  errors.push("--actor is required with --apply");
  if (apply && !reasonStr) errors.push("--reason is required with --apply");
  if (reasonStr.length > REASON_MAX_LEN) errors.push(`--reason longer than ${REASON_MAX_LEN}`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, change: { env, teamId, paused: v.paused, actor: actorStr, reason: reasonStr, apply: apply === true } };
}

/** The pause state currently on a tenant METADATA item (only the literal boolean counts). */
export function currentPauseState(team) {
  return { sending_paused: team?.sending_paused === true };
}

/**
 * What the boundary will do for this tenant after the change: the pause flag
 * is only one of two gates, so "off" on an inactive subscription still blocks.
 * Returns null when real sends are allowed, else the reason sms_provider logs.
 */
export function effectivePauseReason(team, paused) {
  return pauseReason({ ...(team ?? {}), sending_paused: paused });
}

/**
 * Audit entry appended to METADATA.sending_pause_audit. Deliberately narrow:
 * no credentials, no lead data, no identifiers beyond the tenant id and actor.
 */
export function pauseAuditEntry({ actor, environment, teamId, reason, before, after, nowMs = Date.now() } = {}) {
  if (!actor || !environment || !teamId) throw new Error("actor, environment, teamId required");
  if (!reason || !String(reason).trim()) throw new Error("reason required");
  if (typeof before?.sending_paused !== "boolean" || typeof after?.sending_paused !== "boolean") throw new Error("before/after.sending_paused must be booleans");
  return {
    at: new Date(nowMs).toISOString(),
    at_ms: nowMs,
    actor: String(actor),
    environment: String(environment),
    team_id: String(teamId),
    reason: String(reason).trim().slice(0, REASON_MAX_LEN),
    before: { sending_paused: before.sending_paused },
    after:  { sending_paused: after.sending_paused },
    tool: PAUSE_TOOL,
  };
}

/**
 * UpdateCommand params: SET sending_paused, append the audit entry.
 * Condition attribute_exists(PK) — never creates a tenant. No other tenant
 * field is touched.
 */
export function pauseUpdateParams({ tableName, teamId, paused, audit, nowMs = Date.now() } = {}) {
  if (!tableName || !teamId) throw new Error("tableName, teamId required");
  if (typeof paused !== "boolean") throw new Error("paused must be a boolean");
  if (!audit) throw new Error("audit entry required");
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression:
      "SET sending_paused = :p, updated_at = :now, " +
      "sending_pause_audit = list_append(if_not_exists(sending_pause_audit, :empty), :entry)",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":p": paused, ":now": nowMs, ":empty": [], ":entry": [audit] },
    ReturnValues: "ALL_NEW",
  };
}

/** Readback check: does the persisted item carry exactly the flag we wrote? */
export function pauseReadbackMatches(item, paused) {
  return item != null && typeof paused === "boolean" && item.sending_paused === paused;
}

/** The command that restores `before` (shown after every apply). */
export function pauseRollbackCommand({ environment, teamId, before, actor = "<actor>" } = {}) {
  const value = before?.sending_paused === true ? "on" : "off";
  return `node ../tooling_test_scripts/pause_sending.mjs --env ${environment} --team ${teamId} ` +
    `--actor ${actor} --reason "rollback" ${value} --apply`;
}

export { ALLOWED_SUBSCRIPTION_STATES };
