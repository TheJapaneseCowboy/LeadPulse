/**
 * Simulator Lambda handler on the fakes (dashboard Solo | Team switch): one
 * opted-in login yields two siblings, TEAM#<id>-SIM (Team shape) and
 * TEAM#<id>-SIM-SOLO (Solo shape), each generated from its own SIMCONFIG row.
 * Runs the REAL lambda_src/simulator/index.mjs control flow against the
 * in-memory DynamoDB (tests/_helpers/fake_aws_sdk.mjs); the public webhook
 * posts the tick makes are captured by a fetch stub.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, seed, getRow, rows } from "./_helpers/fake_aws_sdk.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME       = "leadpulse-test-master";
process.env.SECRET_TWILIO    = "leadpulse/test/twilio";
process.env.SECRET_CRM_FUB   = "leadpulse/test/crm/fub";
process.env.SECRET_ANTHROPIC = "leadpulse/test/anthropic";
process.env.SIM_TEAM_IDS     = "";
process.env.SIM_BACKFILL_DAYS = "7";   // smaller history keeps the fake quick; shape is what matters

const { handler } = await import("../lambda_src/simulator/index.mjs");
const { SIM_AGENTS, SIM_BROKER, SOLO_BROKER_AGENT_ID, fictionalTeamNumber } = await import("../lambda_src/simulator/personas.mjs");
const { simConfigItem } = await import("../lambda_src/dashboard/mock_view.mjs");
const { simSmsItem } = await import("../lambda_src/simulator/sms_provider.mjs");

const TABLE = process.env.TABLE_NAME;
const REAL  = "TEAM-sim00000000000000000001";
const TEAM_SIB = `${REAL}-SIM`;
const SOLO_SIB = `${REAL}-SIM-SOLO`;
const REAL_META = {
  PK: `TEAM#${REAL}`, SK: "METADATA", team_id: REAL, plan: "team", max_agents: 2,
  broker_name: "Karoly Test", broker_phone: "+15125550123", brokerage_name: "Real Brokerage", ai_persona_name: "Sarah",
  subscription_status: "active", onboarding_complete: true, fub_auth_method: "oauth", twilio_number: "+15125550100",
  fub_oauth_credentials: { access_token: "secret" }, stripe_customer_id: "cus_1",
};

const net = { calls: [] };
globalThis.fetch = async (url, init = {}) => {
  net.calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ?? null });
  if (String(url).includes("api.anthropic.com")) return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "ok" }] }), text: async () => "" };
  return { ok: true, status: 200, json: async () => ({}), text: async () => "" };   // webhook routes: accepted
};
let logs = [];
const quiet = async (fn) => {
  const l = mock.method(console, "log", (s) => { try { logs.push(JSON.parse(s)); } catch {} });
  try { return await fn(); } finally { l.mock.restore(); }
};
function setup({ team = true, solo = true, soloEnabled = true } = {}) {
  resetFake(); net.calls = []; logs = [];
  fake.secrets.set(process.env.SECRET_TWILIO, { authToken: "tok" });
  fake.secrets.set(process.env.SECRET_CRM_FUB, { system_key: "sys" });
  fake.secrets.set(process.env.SECRET_ANTHROPIC, { api_key: "k" });
  seed(TABLE, REAL_META);
  if (team) seed(TABLE, simConfigItem({ teamId: REAL, enabled: true, nowMs: 1000, profile: "team" }));
  if (solo) seed(TABLE, simConfigItem({ teamId: REAL, enabled: soloEnabled, nowMs: 1000, profile: "solo" }));
}
const part = (teamId, suffix) => rows(TABLE, (r) => r.PK === `TEAM#${teamId}${suffix ? `#${suffix}` : ""}`);
const agentRows = (teamId) => part(teamId).filter((r) => String(r.SK).startsWith("AGENT#"));

test("one opted-in login, two SIMCONFIG rows → two siblings, each generated with its own shape", async () => {
  setup();
  const out = await quiet(() => handler({}));
  assert.equal(out.teams, 2);
  assert.deepEqual(out.results.map((r) => [r.teamId, r.profile]), [[TEAM_SIB, "team"], [SOLO_SIB, "solo"]]);
  assert.ok(out.results.every((r) => !r.error && !r.skipped), JSON.stringify(out.results));

  // Team sibling: plan copied, four agents, at least four seats, no broker phone.
  const t = getRow(TABLE, `TEAM#${TEAM_SIB}`, "METADATA");
  assert.equal(t.simulated, true); assert.equal(t.simulated_from, REAL); assert.equal(t.sim_profile, "team");
  assert.equal(t.plan, "team"); assert.equal(t.max_agents, SIM_AGENTS.length); assert.equal("broker_phone" in t, false);
  assert.equal(t.twilio_number, fictionalTeamNumber(TEAM_SIB));
  assert.deepEqual(agentRows(TEAM_SIB).map((a) => a.agent_id).sort(), SIM_AGENTS.map((a) => a.agent_id).sort());
  assert.ok(part(TEAM_SIB, "LPP").length > 0, "Team history carries LPP events");
  const teamClaimed = part(TEAM_SIB, "LEAD").filter((l) => l.routing_status === "CLAIMED");
  assert.ok(teamClaimed.length > 0 && teamClaimed.every((l) => SIM_AGENTS.some((a) => a.agent_id === l.assigned_agent)));

  // Solo sibling: plan solo, one seat, EMPTY roster, fictional broker phone; history claimed by SOLO_BROKER, no LPP.
  const s = getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA");
  assert.equal(s.simulated, true); assert.equal(s.simulated_from, REAL); assert.equal(s.sim_profile, "solo");
  assert.equal(s.plan, "solo"); assert.equal(s.max_agents, 1);
  assert.equal(s.broker_phone, SIM_BROKER.phone_number); assert.notEqual(s.broker_phone, REAL_META.broker_phone);
  assert.equal(s.broker_name, REAL_META.broker_name);
  assert.equal(s.twilio_number, fictionalTeamNumber(SOLO_SIB)); assert.notEqual(s.twilio_number, t.twilio_number);
  assert.deepEqual(agentRows(SOLO_SIB), [], "Solo sibling must have no AGENT rows (routing takes SOLO_BROKER on an empty roster)");
  assert.deepEqual(part(SOLO_SIB, "LPP"), []);
  const soloLeads = part(SOLO_SIB, "LEAD");
  const soloClaimed = soloLeads.filter((l) => l.routing_status === "CLAIMED");
  assert.ok(soloLeads.length > 0 && soloClaimed.length > 0);
  assert.ok(soloClaimed.every((l) => l.assigned_agent === SOLO_BROKER_AGENT_ID), "every claimed Solo lead belongs to the broker");
  assert.ok(part(SOLO_SIB, "APPT").every((a) => a.agent_id === SOLO_BROKER_AGENT_ID));
  for (const k of ["fub_oauth_credentials", "stripe_customer_id"]) { assert.equal(k in t, false, k); assert.equal(k in s, false, k); }

  // Each opt-in row is marked ready with its own sibling id; the real tenant is untouched.
  const cfgTeam = getRow(TABLE, `TEAM#${REAL}`, "SIMCONFIG");
  const cfgSolo = getRow(TABLE, `TEAM#${REAL}`, "SIMCONFIG#SOLO");
  assert.ok(cfgTeam.ready_at > 0); assert.equal(cfgTeam.sim_team_id, TEAM_SIB);
  assert.ok(cfgSolo.ready_at > 0); assert.equal(cfgSolo.sim_team_id, SOLO_SIB);
  assert.deepEqual(getRow(TABLE, `TEAM#${REAL}`, "METADATA"), REAL_META, "the real tenant's METADATA is never written");
  assert.equal(part(REAL, "LEAD").length, 0);
  // Nothing ever went to a carrier or a CRM: only our own webhook routes were called.
  assert.ok(net.calls.every((c) => c.url.startsWith("https://api.dev.appointmentturn.com/")), JSON.stringify(net.calls.map((c) => c.url)));
});

test("second tick is idempotent: no second backfill, Solo roster stays empty, seat and plan stay pinned", async () => {
  setup();
  await quiet(() => handler({}));
  const soloLeadsBefore = part(SOLO_SIB, "LEAD").length;
  const teamLeadsBefore = part(TEAM_SIB, "LEAD").length;
  // Pretend someone edited the sibling by hand (or an older tick wrote Team facts): the tick repairs it.
  const s = getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA");
  seed(TABLE, { ...s, plan: "team", max_agents: 4, broker_phone: "+15125550999" });
  const out = await quiet(() => handler({}));
  assert.equal(out.teams, 2);
  const s2 = getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA");
  assert.equal(s2.plan, "solo"); assert.equal(s2.max_agents, 1); assert.equal(s2.broker_phone, SIM_BROKER.phone_number);
  assert.deepEqual(agentRows(SOLO_SIB), []);
  // Backfill ran once per sibling (state.backfilled); new leads this tick are at most MAX_LEADS_PER_TICK each.
  assert.ok(part(SOLO_SIB, "LEAD").length - soloLeadsBefore <= 3);
  assert.ok(part(TEAM_SIB, "LEAD").length - teamLeadsBefore <= 3);
  assert.equal(logs.filter((l) => l.event === "SIM_BACKFILL_DONE").length, 2, "exactly one backfill per sibling across both ticks");
  assert.equal(getRow(TABLE, `TEAM#${SOLO_SIB}#SIM`, "STATE").backfilled, true);
});

test("a handoff text captured for the Solo broker claims the lead as SOLO_BROKER; a text to a Team agent phone on the Solo sibling does nothing", async () => {
  setup({ team: false });
  await quiet(() => handler({}));
  const state = getRow(TABLE, `TEAM#${SOLO_SIB}#SIM`, "STATE");
  const nowMs = Date.now() + 5_000;   // after the tick's SMS cursor
  // Two fresh PENDING leads (as the worker writes them) and the handoff texts the product would have captured.
  const mk = (phone, name) => ({ PK: `TEAM#${SOLO_SIB}#LEAD`, SK: `LEAD#${phone}`, lead_id: `LEAD#${phone}`, team_id: SOLO_SIB, phone, name, routing_status: "PENDING", routing_dispatched_at: nowMs, created_at: new Date(nowMs).toISOString(), simulated: true });
  seed(TABLE, mk("+15005559901", "Zed Broker-Claim"));
  seed(TABLE, mk("+15005559902", "Yan Agent-Phone"));
  seed(TABLE, simSmsItem({ teamId: SOLO_SIB, to: SIM_BROKER.phone_number, from: "+15005550100", body: "🔔 Hot lead: Zed Broker-Claim is interested in 1 Main St. Reply YES to claim.", nowMs, seq: 1, purpose: "agent" }));
  seed(TABLE, simSmsItem({ teamId: SOLO_SIB, to: SIM_AGENTS[0].phone_number, from: "+15005550100", body: "🔔 Hot lead: Yan Agent-Phone is interested in 2 Main St. Reply YES to claim.", nowMs, seq: 2, purpose: "agent" }));
  // Deterministic: the broker already let the timer lapse once, so this tick claims (no 10 % "never" roll).
  seed(TABLE, { ...state, claims: { ...(state.claims ?? {}), "LEAD#+15005559901": "lapsed_once", "LEAD#+15005559902": "lapsed_once" }, lock_until: undefined });
  const out = await quiet(() => handler({}));
  assert.equal(out.results[0].claims, 1, JSON.stringify(out.results));
  const claimed = getRow(TABLE, `TEAM#${SOLO_SIB}#LEAD`, "LEAD#+15005559901");
  assert.equal(claimed.routing_status, "CLAIMED"); assert.equal(claimed.assigned_agent, SOLO_BROKER_AGENT_ID); assert.ok(claimed.claimed_at > nowMs);
  const untouched = getRow(TABLE, `TEAM#${SOLO_SIB}#LEAD`, "LEAD#+15005559902");
  assert.equal(untouched.routing_status, "PENDING", "an agent-phone text is nobody's on a Solo sibling");
  assert.deepEqual(agentRows(SOLO_SIB), []);
  assert.deepEqual(part(SOLO_SIB, "LPP"), [], "the simulator never writes LPP for the broker");
});

test("an opted-out Solo row generates nothing; a Team-only login gets exactly one sibling; no rows at all → no work", async () => {
  setup({ soloEnabled: false });
  let out = await quiet(() => handler({}));
  assert.equal(out.teams, 1); assert.equal(out.results[0].teamId, TEAM_SIB);
  assert.equal(getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA"), null);
  assert.equal(getRow(TABLE, `TEAM#${REAL}`, "SIMCONFIG#SOLO").ready_at, undefined);

  setup({ solo: false });
  out = await quiet(() => handler({}));
  assert.equal(out.teams, 1);
  assert.equal(getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA"), null);

  setup({ team: false, solo: false });
  out = await quiet(() => handler({}));
  assert.deepEqual(out, { teams: 0 });
  assert.ok(logs.some((l) => l.event === "SIM_NO_TEAMS"));
});

test("a Solo row whose real tenant has no METADATA still yields a Solo-shaped sibling (defaults, fictional broker phone)", async () => {
  setup({ team: false });
  fake.tables.get(TABLE).delete(`TEAM#${REAL}\u0000METADATA`);
  const out = await quiet(() => handler({}));
  assert.equal(out.teams, 1);
  const s = getRow(TABLE, `TEAM#${SOLO_SIB}`, "METADATA");
  assert.equal(s.plan, "solo"); assert.equal(s.max_agents, 1); assert.equal(s.broker_phone, SIM_BROKER.phone_number);
  assert.equal(s.broker_name, SIM_BROKER.name); assert.equal(s.simulated_from, REAL);
  assert.deepEqual(agentRows(SOLO_SIB), []);
});

test("manual invoke can target the Solo sibling alone", async () => {
  setup();
  const out = await quiet(() => handler({ teamIds: [SOLO_SIB] }));
  assert.equal(out.teams, 1); assert.equal(out.results[0].teamId, SOLO_SIB); assert.equal(out.results[0].profile, "solo");
  assert.equal(getRow(TABLE, `TEAM#${TEAM_SIB}`, "METADATA"), null, "the Team sibling was not asked for");
  assert.ok(getRow(TABLE, `TEAM#${REAL}`, "SIMCONFIG#SOLO").ready_at > 0);
  assert.equal(getRow(TABLE, `TEAM#${REAL}`, "SIMCONFIG").ready_at, undefined);
});
