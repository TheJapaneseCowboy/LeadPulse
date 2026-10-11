#!/usr/bin/env node
/**
 * set_intake_rules.mjs — the ONLY supported way to change a tenant's FUB intake
 * allowlist (METADATA.fub_intake_sources / fub_intake_tags). Default is DRY RUN:
 * it loads the tenant, validates the proposed rules, prints the diff and exits.
 * `--apply` performs one conditional UpdateItem that sets the two lists and
 * appends an audit entry (actor, env, tenant, time, before/after, reason), then
 * reads the item back and prints the rollback command.
 *
 * It never creates a tenant, never touches any other field, never enrolls
 * existing contacts (gate.mjs only sees NEW peopleCreated events), and refuses
 * wildcards. An empty --sources and --tags together disables intake (the gate
 * then rejects every lead with no_rules_configured).
 *
 * ACTIVATION WARNING: on a tenant that is FUB-connected and active, applying a
 * non-empty allowlist lets matching NEW FUB leads flow into the existing AI
 * texting pipeline. Apply on a real tenant only when that is intended.
 *
 * Usage (AWS creds in env, run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/set_intake_rules.mjs --env dev --team TEAM-abc \
 *        --sources "zillow,realtor.com" --tags "inbound" --actor karoly \
 *        --reason "pilot: website + zillow only" [--apply]
 *   --sources / --tags: comma-separated; pass "" to clear one list.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  validateIntakeRules, currentRules, diffRules, intakeAuditEntry,
  intakeRulesUpdateParams, readbackMatches, rollbackCommand,
} from "../leadpulse_infra/lambda_src/fub_lead_worker/intake_rules.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? (process.argv[i + 1] ?? "") : undefined;
};
const ENV    = arg("env");
const TEAM   = arg("team");
const ACTOR  = arg("actor") ?? process.env.USER ?? "";
const REASON = arg("reason") ?? "";
const APPLY  = process.argv.includes("--apply");
const split  = (v) => (v == null ? undefined : v.split(",").map((s) => s.trim()).filter(Boolean));

if (!ENV || !TEAM || !["dev", "prod"].includes(ENV)) {
  console.error('usage: set_intake_rules.mjs --env <dev|prod> --team <TEAM_ID> [--sources a,b] [--tags x,y] --actor <name> --reason "<why>" [--apply]');
  process.exit(2);
}
if (arg("sources") === undefined && arg("tags") === undefined) {
  console.error("nothing to change: pass --sources and/or --tags (\"\" clears a list)");
  process.exit(2);
}

const TABLE = `leadpulse-${ENV}-master`;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION ?? "us-east-1" }));

const teamRes = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${TEAM}`, SK: "METADATA" } }));
const team = teamRes.Item;
if (!team) { console.error(`tenant ${TEAM} not found in ${TABLE} — this tool never creates one`); process.exit(1); }

const before = currentRules(team);
const proposed = {
  sources: arg("sources") === undefined ? before.sources : split(arg("sources")),
  tags:    arg("tags")    === undefined ? before.tags    : split(arg("tags")),
};
const v = validateIntakeRules(proposed);
if (!v.ok) { console.error("invalid rules:\n  " + v.errors.join("\n  ")); process.exit(1); }
const after = v.rules;
const diff = diffRules(before, after);

console.log(`env=${ENV} table=${TABLE} team=${TEAM}`);
console.log(`tenant: subscription_status=${team.subscription_status ?? "(missing)"} fub_auth=${team.fub_auth_method ?? "(none)"} simulated=${team.simulated === true}`);
console.log(`before: sources=${JSON.stringify(before.sources)} tags=${JSON.stringify(before.tags)}`);
console.log(`after:  sources=${JSON.stringify(after.sources)} tags=${JSON.stringify(after.tags)}`);
console.log(`diff:   +sources=${JSON.stringify(diff.added.sources)} -sources=${JSON.stringify(diff.removed.sources)} +tags=${JSON.stringify(diff.added.tags)} -tags=${JSON.stringify(diff.removed.tags)}`);
if (after.sources.length === 0 && after.tags.length === 0) console.log("note: empty rules = intake DISABLED for this tenant (default deny)");
if (!diff.changed) { console.log("no change — nothing to apply"); process.exit(0); }

if (!APPLY) {
  console.log("DRY RUN — re-run with --apply (and --actor, --reason) to write. Nothing was changed.");
  process.exit(0);
}
if (!ACTOR || !REASON.trim()) { console.error("--actor and --reason are required with --apply"); process.exit(2); }

const audit = intakeAuditEntry({ actor: ACTOR, environment: ENV, teamId: TEAM, reason: REASON, before, after });
const res = await ddb.send(new UpdateCommand(intakeRulesUpdateParams({ tableName: TABLE, teamId: TEAM, rules: after, audit })));
const persisted = res.Attributes ?? (await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${TEAM}`, SK: "METADATA" } }))).Item;
if (!readbackMatches(persisted, after)) {
  console.error("READBACK MISMATCH — persisted rules differ from what was written; inspect the item before retrying");
  console.error(`persisted: sources=${JSON.stringify(persisted?.fub_intake_sources)} tags=${JSON.stringify(persisted?.fub_intake_tags)}`);
  process.exit(1);
}
console.log(`applied + readback OK (audit entries now: ${Array.isArray(persisted.fub_intake_audit) ? persisted.fub_intake_audit.length : "?"})`);
console.log("rollback: " + rollbackCommand({ environment: ENV, teamId: TEAM, before, actor: ACTOR }));
