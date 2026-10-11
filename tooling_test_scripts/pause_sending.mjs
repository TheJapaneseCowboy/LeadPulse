#!/usr/bin/env node
/**
 * pause_sending.mjs — the ONLY supported way to flip a tenant's emergency stop
 * (METADATA.sending_paused). While it is on, every outbound SMS of that tenant
 * is refused at the provider boundary (lambda_src/ai/sms_provider.mjs, `paused`
 * route, SEND_PAUSED log) — AI replies, routing/escalation agent alerts,
 * nurture drips, outbox flushes, missed-call text-backs, the welcome SMS.
 * Inbound traffic, the dashboard and the CRM sync are untouched; a simulated
 * tenant keeps capturing SIMSMS rows regardless.
 *
 * Default is DRY RUN: it loads the tenant, validates the change, prints the
 * before/after and exits. `--apply` performs one conditional UpdateItem that
 * sets the flag and appends an audit entry (actor, env, tenant, time,
 * before/after, reason), then reads the item back and prints the rollback
 * command. It never creates a tenant and never touches any other field.
 *
 * NOTE: a refused message is dropped, not queued — un-pausing does not replay
 * what was blocked (see the KNOWN LIMIT in sms_provider.mjs). "off" on a
 * tenant whose subscription_status is not live still blocks: the tool prints
 * the effective state so that is visible before you apply.
 *
 * Usage (AWS creds in env, run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/pause_sending.mjs --env dev --team TEAM-abc \
 *        --actor karoly --reason "carrier complaint, stop until reviewed" on [--apply]
 *   node ../tooling_test_scripts/pause_sending.mjs --env dev --team TEAM-abc \
 *        --actor karoly --reason "reviewed, resuming" off --apply
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  parsePauseArgs, validatePauseChange, currentPauseState, effectivePauseReason,
  pauseAuditEntry, pauseUpdateParams, pauseReadbackMatches, pauseRollbackCommand,
} from "../leadpulse_infra/lambda_src/ai/sending_pause.mjs";

const USAGE = 'usage: pause_sending.mjs --env <dev|prod> --team <TEAM_ID> --actor <name> --reason "<why>" on|off [--apply]';

const parsed = parsePauseArgs(process.argv.slice(2));
if (!parsed.ok) { console.error(parsed.errors.join("\n")); console.error(USAGE); process.exit(2); }
const { env: ENV, team: TEAM, value, apply: APPLY } = parsed.args;
const v = validatePauseChange({
  env: ENV, team: TEAM, value,
  actor:  parsed.args.actor  ?? process.env.USER ?? "",
  reason: parsed.args.reason ?? "",
  apply:  APPLY,
});
if (!v.ok) { console.error(v.errors.join("\n")); console.error(USAGE); process.exit(2); }
const { teamId, paused, actor: ACTOR, reason: REASON } = v.change;

const TABLE = `leadpulse-${ENV}-master`;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION ?? "us-east-1" }));
const KEY = { PK: `TEAM#${teamId}`, SK: "METADATA" };

const teamRes = await ddb.send(new GetCommand({ TableName: TABLE, Key: KEY }));
const team = teamRes.Item;
if (!team) { console.error(`tenant ${teamId} not found in ${TABLE} — this tool never creates one`); process.exit(1); }

const before = currentPauseState(team);
const after  = { sending_paused: paused };
const effective = effectivePauseReason(team, paused);

console.log(`env=${ENV} table=${TABLE} team=${teamId}`);
console.log(`tenant: subscription_status=${team.subscription_status ?? "(missing)"} simulated=${team.simulated === true} audit entries=${Array.isArray(team.sending_pause_audit) ? team.sending_pause_audit.length : 0}`);
console.log(`before: sending_paused=${before.sending_paused}`);
console.log(`after:  sending_paused=${after.sending_paused}`);
console.log(`effective after change: ${effective ? `carrier sends BLOCKED (${effective})` : "carrier sends allowed"}`);
if (team.simulated === true) console.log("note: simulated tenant — texts are captured to SIMSMS regardless of this flag");
if (before.sending_paused === after.sending_paused) { console.log("no change — nothing to apply"); process.exit(0); }

if (!APPLY) {
  console.log("DRY RUN — re-run with --apply (and --actor, --reason) to write. Nothing was changed.");
  process.exit(0);
}

const audit = pauseAuditEntry({ actor: ACTOR, environment: ENV, teamId, reason: REASON, before, after });
const res = await ddb.send(new UpdateCommand(pauseUpdateParams({ tableName: TABLE, teamId, paused, audit })));
const persisted = res.Attributes ?? (await ddb.send(new GetCommand({ TableName: TABLE, Key: KEY }))).Item;
if (!pauseReadbackMatches(persisted, paused)) {
  console.error("READBACK MISMATCH — persisted flag differs from what was written; inspect the item before retrying");
  console.error(`persisted: sending_paused=${JSON.stringify(persisted?.sending_paused ?? null)}`);
  process.exit(1);
}
console.log(`applied + readback OK (audit entries now: ${Array.isArray(persisted.sending_pause_audit) ? persisted.sending_pause_audit.length : "?"})`);
console.log("rollback: " + pauseRollbackCommand({ environment: ENV, teamId, before, actor: ACTOR }));
