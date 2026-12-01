#!/usr/bin/env node
/**
 * set_demo_public.mjs — the ONLY supported way to switch a tenant's public demo
 * intake (METADATA.demo_public, demo_daily_cap, demo_listing) on or off.
 * Default is DRY RUN: it loads the tenant, prints the proposed change and
 * exits. `--apply` performs one conditional UpdateItem that sets the flag,
 * the cap (or removes it → default 25/day), the optional listing, and appends
 * an audit entry (actor, reason, time, values), then reads the row back.
 *
 * What the flag does (ingest/demo.mjs + ingest demoHandler): the dev demo page
 * code/website/demo.html may create leads for THIS tenant without the HMAC
 * secret, under the server-side caps (1 per phone per 24 h, 3 per IP per day,
 * demo_daily_cap per tenant per day, max 200). The AI stops after 5 texts to a
 * demo lead and every demo row expires after 24 h (ai/demo_cap.mjs). Nothing
 * else about the tenant changes; the flag is per tenant, never per env.
 *
 * Usage (AWS creds in env, run from leadpulse_infra/ so @aws-sdk resolves):
 *   node ../tooling_test_scripts/set_demo_public.mjs --env dev --team TEAM-abc \
 *        --on [--cap 25] [--address "1189 Shadow Creek Blvd, Buda, TX 78610" --price "$489,000"] \
 *        --actor karoly --reason "open the demo" [--apply]
 *   node ../tooling_test_scripts/set_demo_public.mjs --env dev --team TEAM-abc --off \
 *        --actor karoly --reason "close the demo" --apply
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { demoFlagUpdateParams, demoCaps, demoListing, DEMO_LIMITS } from "../leadpulse_infra/lambda_src/ingest/demo.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? (process.argv[i + 1] ?? "") : undefined;
};
const has = (name) => process.argv.includes(`--${name}`);
const ENV    = arg("env");
const TEAM   = arg("team");
const ACTOR  = arg("actor") ?? process.env.USER ?? "";
const REASON = arg("reason") ?? "";
const APPLY  = has("apply");
const ON = has("on"), OFF = has("off");

if (!ENV || !TEAM || !["dev", "prod"].includes(ENV) || ON === OFF) {
  console.error('usage: set_demo_public.mjs --env <dev|prod> --team <TEAM_ID> (--on [--cap N] [--address A --price P] | --off) --actor <name> --reason "<why>" [--apply]');
  process.exit(2);
}
if (ENV === "prod") console.error("WARNING: prod tenant. The demo page is never deployed to prod; this flag only lowers the bar on the ingest route for this tenant.");

let cap = null;
if (arg("cap") !== undefined) {
  cap = Number(arg("cap"));
  if (!Number.isInteger(cap) || cap < DEMO_LIMITS.tenantPerDayMin || cap > DEMO_LIMITS.tenantPerDayMax) {
    console.error(`--cap must be an integer between ${DEMO_LIMITS.tenantPerDayMin} and ${DEMO_LIMITS.tenantPerDayMax}`);
    process.exit(1);
  }
}
let listing = null;
if (arg("address") !== undefined || arg("price") !== undefined) {
  listing = { address: arg("address") ?? "", price: arg("price") ?? "" };
  const check = demoListing({ demo_listing: listing });
  if (check.address !== listing.address.trim() || check.price !== listing.price.trim()) {
    console.error("--address and --price must both be non-empty strings of at most 120 characters");
    process.exit(1);
  }
}

const TABLE = `leadpulse-${ENV}-master`;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION ?? "us-east-1" }));

const teamRes = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${TEAM}`, SK: "METADATA" } }));
const team = teamRes.Item;
if (!team) { console.error(`tenant ${TEAM} not found in ${TABLE} — this tool never creates one`); process.exit(1); }

console.log(`env=${ENV} table=${TABLE} team=${TEAM}`);
console.log(`tenant: subscription_status=${team.subscription_status ?? "(missing)"} simulated=${team.simulated === true} twilio_number=${team.twilio_number ? "set" : "(none)"}`);
console.log(`before: demo_public=${team.demo_public === true} demo_daily_cap=${team.demo_daily_cap ?? "(default)"} listing=${JSON.stringify(demoListing(team))}`);
console.log(`after:  demo_public=${ON} demo_daily_cap=${cap ?? "(default)"} listing=${JSON.stringify(listing ?? demoListing(team))} effective caps=${JSON.stringify(demoCaps({ demo_daily_cap: cap }))}`);
if (ON && team.subscription_status !== "active") console.log("note: subscription is not active — the demo route answers 404 until it is");
if (ON && !team.twilio_number) console.log("note: no Twilio number on the tenant — leads are accepted but nothing can be sent");

if (!APPLY) {
  console.log("DRY RUN — re-run with --apply (and --actor, --reason) to write. Nothing was changed.");
  process.exit(0);
}
if (!ACTOR || !REASON) { console.error("--actor and --reason are required with --apply"); process.exit(2); }

const params = demoFlagUpdateParams({ table: TABLE, teamId: TEAM, enabled: ON, dailyCap: cap, listing, actor: ACTOR, reason: REASON });
const res = await ddb.send(new UpdateCommand(params));
const after = res.Attributes ?? {};
console.log(`applied: demo_public=${after.demo_public === true} demo_daily_cap=${after.demo_daily_cap ?? "(default)"} audit_entries=${Array.isArray(after.demo_audit) ? after.demo_audit.length : 0}`);
console.log(`rollback: node ../tooling_test_scripts/set_demo_public.mjs --env ${ENV} --team ${TEAM} ${team.demo_public === true ? "--on" : "--off"}${team.demo_daily_cap != null ? ` --cap ${team.demo_daily_cap}` : ""} --actor <you> --reason "rollback" --apply`);
