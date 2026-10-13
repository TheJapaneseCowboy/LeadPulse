/**
 * Pure intake-rules helpers — node builtins only, unit-tested (tests/intake_rules.test.mjs).
 *
 * Two jobs, shared between the worker, the operator tooling
 * (tooling_test_scripts/set_intake_rules.mjs) and the broker dashboard
 * (dashboard/intake_rules.mjs is a byte-identical copy, drift-guarded in tests):
 *
 *   1. Tenant liveness for enrollment: `isTenantActive(team)`. The worker
 *      fails CLOSED on a missing or non-live subscription state, mirroring
 *      ingest/index.mjs ("Subscription inactive" → 402) and missed_call. The
 *      only live state the product writes today is "active"
 *      (stripe_webhook/verify.mjs buildTenantMetadataItem, scripts/onboard_tenant.sh,
 *      simulator/sim_tenant.mjs); Stripe's own "trialing" is never persisted,
 *      so it is deliberately NOT accepted here — adding a state is a commercial
 *      decision, made by editing ALLOWED_SUBSCRIPTION_STATES in one place.
 *
 *   2. Audited intake-rule changes: validation, the DynamoDB update params
 *      (rules + an appended audit entry, never creating a tenant row), the
 *      readback comparison and the rollback command. The audit entry carries
 *      actor / environment / tenant / time / before / after / reason only —
 *      no credentials, no lead data, no EINs.
 *
 * Default-deny is untouched: an EMPTY sources+tags list is a valid "disable
 * intake" write (gate.mjs then rejects with no_rules_configured); there is no
 * wildcard, and nothing here enrolls historic contacts.
 */

export const ALLOWED_SUBSCRIPTION_STATES = Object.freeze(["active"]);

/** True only when the tenant record carries a live subscription state. */
export function isTenantActive(team, allowed = ALLOWED_SUBSCRIPTION_STATES) {
  const s = team?.subscription_status;
  return typeof s === "string" && allowed.includes(s);
}

/**
 * Sender approval (A2P 10DLC). Same rule as sms_provider.mjs isSenderApproved
 * (tests/activation.test.mjs asserts the two agree): the tenant's own number
 * may carry customer traffic only once its registration is live and the
 * number is attached to the tenant's messaging service.
 */
export function isSenderApproved(team) {
  return team?.a2p_status === "live" && typeof team?.messaging_service_sid === "string" && team.messaging_service_sid.length > 0
    && typeof team?.twilio_number === "string" && team.twilio_number.length > 0;
}

export const RULE_LIMITS = Object.freeze({ maxItems: 50, maxLen: 80 });
const RULE_RE = /^[a-z0-9][a-z0-9 ._+&'/-]*$/; // FUB source/tag names: letters, digits, space, light punctuation

/**
 * Normalize + validate one list of rule values (sources or tags).
 * Returns { ok: true, values } (lowercased, trimmed, deduped, order kept) or
 * { ok: false, errors: [...] }. Wildcards and empty strings are rejected.
 */
export function validateRuleList(values, label = "rule") {
  if (values == null) return { ok: true, values: [] };
  if (!Array.isArray(values)) return { ok: false, errors: [`${label}: expected a list`] };
  const errors = [];
  const out = [];
  for (const raw of values) {
    if (typeof raw !== "string") { errors.push(`${label}: non-string value ${JSON.stringify(raw)}`); continue; }
    const v = raw.trim().toLowerCase();
    if (!v) { errors.push(`${label}: empty value`); continue; }
    if (v === "*" || v.includes("*")) { errors.push(`${label}: wildcard "${raw}" is not allowed (no broad allowlists)`); continue; }
    if (v.length > RULE_LIMITS.maxLen) { errors.push(`${label}: "${raw}" longer than ${RULE_LIMITS.maxLen}`); continue; }
    if (!RULE_RE.test(v)) { errors.push(`${label}: "${raw}" has characters outside [a-z0-9 ._+&'/-]`); continue; }
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > RULE_LIMITS.maxItems) errors.push(`${label}: more than ${RULE_LIMITS.maxItems} values`);
  return errors.length ? { ok: false, errors } : { ok: true, values: out };
}

/** Validate both lists together. */
export function validateIntakeRules({ sources, tags } = {}) {
  const s = validateRuleList(sources, "sources");
  const t = validateRuleList(tags, "tags");
  const errors = [...(s.errors ?? []), ...(t.errors ?? [])];
  if (errors.length) return { ok: false, errors };
  return { ok: true, rules: { sources: s.values, tags: t.values } };
}

/** The rules currently on a tenant METADATA item, normalized the way the gate reads them. */
export function currentRules(team) {
  const norm = (a) => (Array.isArray(a) ? a.map((x) => String(x).trim().toLowerCase()) : []);
  return { sources: norm(team?.fub_intake_sources), tags: norm(team?.fub_intake_tags) };
}

function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** { changed, added: {sources,tags}, removed: {sources,tags} } */
export function diffRules(before, after) {
  const d = (x, y) => x.filter((v) => !y.includes(v));
  const added   = { sources: d(after.sources, before.sources), tags: d(after.tags, before.tags) };
  const removed = { sources: d(before.sources, after.sources), tags: d(before.tags, after.tags) };
  const changed = !(sameList(before.sources, after.sources) && sameList(before.tags, after.tags));
  return { changed, added, removed };
}

/**
 * Audit entry appended to METADATA.fub_intake_audit. Deliberately narrow: no
 * credentials, no lead data, no identifiers beyond the tenant id and actor.
 */
export function intakeAuditEntry({ actor, environment, teamId, reason, before, after, nowMs = Date.now(), tool = "set_intake_rules" } = {}) {
  if (!actor || !environment || !teamId) throw new Error("actor, environment, teamId required");
  if (!reason || !String(reason).trim()) throw new Error("reason required");
  return {
    at: new Date(nowMs).toISOString(),
    at_ms: nowMs,
    actor: String(actor),
    environment: String(environment),
    team_id: String(teamId),
    reason: String(reason).trim().slice(0, 300),
    before: { sources: [...before.sources], tags: [...before.tags] },
    after:  { sources: [...after.sources],  tags: [...after.tags]  },
    tool: String(tool),
  };
}

/**
 * UpdateCommand params: SET the two rule lists, append the audit entry.
 * Condition attribute_exists(PK) — never creates a tenant. No other tenant
 * field is touched.
 */
export function intakeRulesUpdateParams({ tableName, teamId, rules, audit, nowMs = Date.now() } = {}) {
  if (!tableName || !teamId) throw new Error("tableName, teamId required");
  if (!rules || !Array.isArray(rules.sources) || !Array.isArray(rules.tags)) throw new Error("validated rules required");
  if (!audit) throw new Error("audit entry required");
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression:
      "SET fub_intake_sources = :src, fub_intake_tags = :tags, updated_at = :now, " +
      "fub_intake_audit = list_append(if_not_exists(fub_intake_audit, :empty), :entry)",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":src": rules.sources, ":tags": rules.tags, ":now": nowMs, ":empty": [], ":entry": [audit] },
    ReturnValues: "ALL_NEW",
  };
}

/** Readback check: does the persisted item carry exactly the rules we wrote? */
export function readbackMatches(item, rules) {
  const now = currentRules(item);
  return sameList(now.sources, rules.sources) && sameList(now.tags, rules.tags);
}

/** The command that restores `before` (shown after every apply). */
export function rollbackCommand({ environment, teamId, before, actor = "<actor>" } = {}) {
  const q = (list) => (list.length ? list.map((v) => JSON.stringify(v)).join(",") : '""');
  return `node ../tooling_test_scripts/set_intake_rules.mjs --env ${environment} --team ${teamId} ` +
    `--sources ${q(before.sources)} --tags ${q(before.tags)} --actor ${actor} --reason "rollback" --apply`;
}
