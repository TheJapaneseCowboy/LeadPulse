import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveView, simTeamIdFor, isSimTeamId, simConfigItem, simConfigSkFor, mockStatusFields, validateMockBody, normalizeProfile,
  MOCK_BLOCKED_ROUTES, SIMCONFIG_SK, SIMCONFIG_SOLO_SK, SIMCONFIG_GSI_PK, SIM_TEAM_SUFFIX, SIM_SOLO_SUFFIX, MOCK_PROFILES, DEFAULT_PROFILE,
} from "../lambda_src/dashboard/mock_view.mjs";
import * as simTenant from "../lambda_src/simulator/sim_tenant.mjs";
import { SIM_AGENTS, SIM_BROKER, SIM_INTAKE_SOURCES } from "../lambda_src/simulator/personas.mjs";
import { isFictionalNumber } from "../lambda_src/ai/sms_provider.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

// Dev real/mock switch: one broker login, the sibling tenant TEAM#<id>-SIM holds
// mock data. The dashboard assumes the tenant role for the EFFECTIVE tenant id,
// so IAM LeadingKeys ("TEAM#<tag>", "TEAM#<tag>#*") scope the request the same
// way as for a real tenant. Prod never enters the mock view.

test("resolveView: real by default, mock on ?view=mock, never in prod, never for a -SIM login", () => {
  const T = "TEAM-abc";
  assert.deepEqual(resolveView({ query: {}, environment: "dev", route: "GET /v1/metrics", teamId: T }),
    { view: "real", teamId: T, realTeamId: T, profile: null, blocked: false });
  assert.deepEqual(resolveView({ query: { view: "mock" }, environment: "dev", route: "GET /v1/metrics", teamId: T }),
    { view: "mock", teamId: "TEAM-abc-SIM", realTeamId: T, profile: "team", blocked: false });
  assert.deepEqual(resolveView({ query: { view: "MOCK" }, environment: "staging", route: "GET /v1/leads", teamId: T }).view, "mock");
  assert.equal(resolveView({ query: { view: "mock" }, environment: "prod", route: "GET /v1/metrics", teamId: T }).view, "real");
  assert.equal(resolveView({ query: { view: "mock" }, environment: "prod", route: "GET /v1/metrics", teamId: T }).teamId, T);
  assert.equal(resolveView({ query: { view: "mock" }, environment: "dev", route: "GET /v1/metrics", teamId: "TEAM-abc-SIM" }).view, "real");
  assert.equal(resolveView({ query: undefined, environment: undefined, route: "GET /v1/metrics", teamId: T }).view, "real");
});

// Solo | Team profile switch: a second sibling per login, chosen with &profile=solo.
test("resolveView: profile=solo selects the -SIM-SOLO sibling; unknown profiles fall back to Team; no profile outside mock view", () => {
  const T = "TEAM-abc";
  assert.deepEqual(resolveView({ query: { view: "mock", profile: "solo" }, environment: "dev", route: "GET /v1/metrics", teamId: T }),
    { view: "mock", teamId: "TEAM-abc-SIM-SOLO", realTeamId: T, profile: "solo", blocked: false });
  assert.equal(resolveView({ query: { view: "mock", profile: "SOLO" }, environment: "dev", route: "GET /v1/leads", teamId: T }).teamId, "TEAM-abc-SIM-SOLO");
  assert.equal(resolveView({ query: { view: "mock", profile: "team" }, environment: "dev", route: "GET /v1/leads", teamId: T }).teamId, "TEAM-abc-SIM");
  for (const bad of ["brokerage", "", " ", "solo-SIM", 1, null, {}]) {
    const out = resolveView({ query: { view: "mock", profile: bad }, environment: "dev", route: "GET /v1/leads", teamId: T });
    assert.equal(out.teamId, "TEAM-abc-SIM", `profile ${JSON.stringify(bad)} must fall back to Team`);
    assert.equal(out.profile, "team");
  }
  // profile without view=mock is ignored: real data, never a sibling.
  const real = resolveView({ query: { profile: "solo" }, environment: "dev", route: "GET /v1/leads", teamId: T });
  assert.equal(real.view, "real"); assert.equal(real.teamId, T); assert.equal(real.profile, null);
  // Prod refuses the Solo sibling exactly as it refuses the Team one.
  const prod = resolveView({ query: { view: "mock", profile: "solo" }, environment: "prod", route: "GET /v1/leads", teamId: T });
  assert.equal(prod.view, "real"); assert.equal(prod.teamId, T);
  // A -SIM-SOLO login can never nest another sibling.
  assert.equal(resolveView({ query: { view: "mock", profile: "solo" }, environment: "dev", route: "GET /v1/leads", teamId: "TEAM-abc-SIM-SOLO" }).view, "real");
  // Blocked routes stay blocked for the Solo sibling.
  assert.equal(resolveView({ query: { view: "mock", profile: "solo" }, environment: "dev", route: "POST /v1/billing", teamId: T }).blocked, true);
  assert.deepEqual([...MOCK_PROFILES], ["team", "solo"]); assert.equal(DEFAULT_PROFILE, "team");
  assert.equal(normalizeProfile(" Solo "), "solo"); assert.equal(normalizeProfile("x"), null); assert.equal(normalizeProfile(undefined), null);
});

test("resolveView: money, CRM, import, deletion and the opt-in itself are blocked in mock view", () => {
  for (const r of MOCK_BLOCKED_ROUTES) {
    const out = resolveView({ query: { view: "mock" }, environment: "dev", route: r, teamId: "TEAM-abc" });
    assert.equal(out.blocked, true, r);
    const real = resolveView({ query: {}, environment: "dev", route: r, teamId: "TEAM-abc" });
    assert.equal(real.blocked, false, `${r} must still work in real view`);
  }
  assert.ok(MOCK_BLOCKED_ROUTES.has("POST /v1/account/delete"));
  assert.ok(MOCK_BLOCKED_ROUTES.has("POST /v1/billing"));
  assert.ok(MOCK_BLOCKED_ROUTES.has("GET /v1/billing"));
  assert.ok(MOCK_BLOCKED_ROUTES.has("PUT /v1/config/crm"));
  assert.ok(MOCK_BLOCKED_ROUTES.has("POST /v1/agents/import"));
});

test("sibling id is a plain suffix: valid as an STS session-tag value and in a URL path (no '#')", () => {
  const id = simTeamIdFor("TEAM-0123456789abcdef01234567");
  assert.equal(id, "TEAM-0123456789abcdef01234567-SIM");
  assert.match(id, /^[\p{L}\p{Z}\p{N}_.:/=+\-@]+$/u, "STS tag value charset");
  assert.equal(encodeURIComponent(id), id);
  assert.ok(isSimTeamId(id));
  assert.equal(isSimTeamId("TEAM-abc"), false);
  // LeadingKeys for the sibling tag do NOT cover the real partition and vice versa.
  assert.equal(`TEAM#${id}`.startsWith("TEAM#TEAM-0123456789abcdef01234567#"), false);
  // Solo sibling: same guarantees, distinct partition from both the real tenant and the Team sibling.
  const solo = simTeamIdFor("TEAM-0123456789abcdef01234567", "solo");
  assert.equal(solo, "TEAM-0123456789abcdef01234567-SIM-SOLO");
  assert.match(solo, /^[\p{L}\p{Z}\p{N}_.:/=+\-@]+$/u);
  assert.equal(encodeURIComponent(solo), solo);
  assert.ok(isSimTeamId(solo));
  assert.notEqual(solo, id);
  assert.equal(`TEAM#${solo}`.startsWith(`TEAM#${id}#`), false);
  assert.equal(`TEAM#${id}`.startsWith(`TEAM#${solo}`), false);
  assert.equal(simTeamIdFor("X", undefined), "X-SIM"); assert.equal(simTeamIdFor("X", "nonsense"), "X-SIM");
});

test("SIMCONFIG row: on the real partition, discoverable through lead-status-index, keeps requested_at/ready_at", () => {
  const first = simConfigItem({ teamId: "TEAM-abc", enabled: true, nowMs: 1000 });
  assert.equal(first.PK, "TEAM#TEAM-abc");
  assert.equal(first.SK, SIMCONFIG_SK);
  assert.equal(first.gsi1pk, SIMCONFIG_GSI_PK);
  assert.equal(first.gsi1sk, "TEAM-abc");
  assert.equal(first.sim_team_id, "TEAM-abc-SIM");
  assert.equal(first.enabled, true);
  assert.equal(first.requested_at, 1000);
  assert.equal("ready_at" in first, false);
  const off = simConfigItem({ teamId: "TEAM-abc", enabled: false, nowMs: 2000, previous: { ...first, ready_at: 1500 } });
  assert.equal(off.enabled, false);
  assert.equal(off.requested_at, 1000);
  assert.equal(off.ready_at, 1500);
  assert.equal(simConfigItem({ teamId: "T", enabled: "yes" }).enabled, false);
  assert.equal(first.profile, "team");
  assert.equal(simConfigSkFor(), SIMCONFIG_SK); assert.equal(simConfigSkFor("team"), SIMCONFIG_SK);
});

test("SIMCONFIG#SOLO row: its own sort key and GSI sort key, same partition and GSI hash, never touches the Team row", () => {
  const solo = simConfigItem({ teamId: "TEAM-abc", enabled: true, nowMs: 1000, profile: "solo" });
  assert.equal(solo.PK, "TEAM#TEAM-abc");
  assert.equal(solo.SK, SIMCONFIG_SOLO_SK); assert.equal(solo.SK, "SIMCONFIG#SOLO");
  assert.equal(simConfigSkFor("solo"), SIMCONFIG_SOLO_SK);
  assert.equal(solo.gsi1pk, SIMCONFIG_GSI_PK, "one GSI query must find both profiles");
  assert.equal(solo.gsi1sk, "TEAM-abc#solo");
  assert.equal(solo.sim_team_id, "TEAM-abc-SIM-SOLO");
  assert.equal(solo.profile, "solo");
  assert.equal("ready_at" in solo, false);
  const team = simConfigItem({ teamId: "TEAM-abc", enabled: true, nowMs: 1000 });
  assert.notEqual(solo.SK, team.SK); assert.notEqual(solo.gsi1sk, team.gsi1sk);
  // Turning Solo off keeps its own ready_at/requested_at; an unknown profile writes the Team row.
  const off = simConfigItem({ teamId: "TEAM-abc", enabled: false, nowMs: 2000, previous: { ...solo, ready_at: 1500 }, profile: "solo" });
  assert.equal(off.SK, SIMCONFIG_SOLO_SK); assert.equal(off.enabled, false); assert.equal(off.requested_at, 1000); assert.equal(off.ready_at, 1500);
  assert.equal(simConfigItem({ teamId: "T", enabled: true, profile: "garbage" }).SK, SIMCONFIG_SK);
});

test("team/status fields and opt-in body validation", () => {
  const none = { team: { team_id: "T-SIM", enabled: false, ready: false }, solo: { team_id: "T-SIM-SOLO", enabled: false, ready: false } };
  assert.deepEqual(mockStatusFields({ view: "real", realTeamId: "T", config: null }),
    { view: "real", real_team_id: "T", mock_team_id: "T-SIM", mock_enabled: false, mock_ready: false, mock_profile: "team", mock_profiles: none });
  assert.deepEqual(mockStatusFields({ view: "real", realTeamId: "T", config: { enabled: true, ready_at: 5 } }),
    { view: "real", real_team_id: "T", mock_team_id: "T-SIM", mock_enabled: true, mock_ready: true, mock_profile: "team",
      mock_profiles: { ...none, team: { team_id: "T-SIM", enabled: true, ready: true } } });
  assert.deepEqual(validateMockBody({ enabled: true }), { ok: true, enabled: true, profile: "team" });
  assert.equal(validateMockBody({ enabled: "true" }).ok, false);
  assert.equal(validateMockBody(null).ok, false);
  assert.equal(validateMockBody([]).ok, false);
});

test("team/status fields per profile: both rows reported, the profile in use drives mock_enabled/mock_ready", () => {
  const configs = { team: { enabled: true, ready_at: 5 }, solo: { enabled: true } };   // Solo requested, not generated yet
  const inSolo = mockStatusFields({ view: "mock", realTeamId: "T", profile: "solo", configs });
  assert.equal(inSolo.mock_profile, "solo"); assert.equal(inSolo.mock_team_id, "T-SIM-SOLO");
  assert.equal(inSolo.mock_enabled, true); assert.equal(inSolo.mock_ready, false);
  assert.deepEqual(inSolo.mock_profiles, {
    team: { team_id: "T-SIM", enabled: true, ready: true },
    solo: { team_id: "T-SIM-SOLO", enabled: true, ready: false },
  });
  const inTeam = mockStatusFields({ view: "mock", realTeamId: "T", profile: "team", configs });
  assert.equal(inTeam.mock_ready, true); assert.equal(inTeam.mock_team_id, "T-SIM");
  assert.deepEqual(inTeam.mock_profiles, inSolo.mock_profiles, "the per-profile map does not depend on the profile in use");
  // Missing rows, null rows and a malformed ready_at read as not ready; an unknown profile reads as Team.
  const sparse = mockStatusFields({ view: "real", realTeamId: "T", profile: "nope", configs: { solo: null, team: { enabled: true, ready_at: 0 } } });
  assert.equal(sparse.mock_profile, "team"); assert.equal(sparse.mock_ready, false); assert.equal(sparse.mock_profiles.solo.enabled, false);
  // `config` fills the profile in use only when `configs` has no entry for it.
  const both = mockStatusFields({ view: "real", realTeamId: "T", profile: "solo", config: { enabled: true, ready_at: 1 }, configs: { team: { enabled: true, ready_at: 2 } } });
  assert.equal(both.mock_profiles.solo.ready, true); assert.equal(both.mock_profiles.team.ready, true);
  // Opt-in body: profile optional, case-insensitive, anything else refused with its own error.
  assert.deepEqual(validateMockBody({ enabled: true, profile: "solo" }), { ok: true, enabled: true, profile: "solo" });
  assert.deepEqual(validateMockBody({ enabled: false, profile: "TEAM" }), { ok: true, enabled: false, profile: "team" });
  for (const bad of ["brokerage", "", 7, null, ["solo"], { profile: "solo" }]) {
    assert.deepEqual(validateMockBody({ enabled: true, profile: bad }), { ok: false, error: "profile_invalid" }, JSON.stringify(bad));
  }
  assert.equal(validateMockBody({ profile: "solo" }).error, "enabled_required");
});

// ── Simulator side ────────────────────────────────────────────────────────────
test("simulator and dashboard agree on the SIMCONFIG contract and the sibling suffix", () => {
  assert.equal(simTenant.SIMCONFIG_SK, SIMCONFIG_SK);
  assert.equal(simTenant.SIMCONFIG_GSI_PK, SIMCONFIG_GSI_PK);
  assert.equal(simTenant.SIM_TEAM_SUFFIX, SIM_TEAM_SUFFIX);
  assert.equal(simTenant.SIMCONFIG_SOLO_SK, SIMCONFIG_SOLO_SK);
  assert.equal(simTenant.SIM_SOLO_SUFFIX, SIM_SOLO_SUFFIX);
  assert.deepEqual([...simTenant.MOCK_PROFILES], [...MOCK_PROFILES]);
  assert.equal(simTenant.DEFAULT_PROFILE, DEFAULT_PROFILE);
  assert.equal(simTenant.simTeamIdFor("X"), simTeamIdFor("X"));
  assert.equal(simTenant.simTeamIdFor("X", "solo"), simTeamIdFor("X", "solo"));
  assert.equal(simTenant.normalizeProfile("Solo"), normalizeProfile("Solo"));
  // The GSI the simulator queries exists with gsi1pk as its hash key.
  const ddb = read("../dynamodb_main.tf");
  assert.ok(/name\s*=\s*"lead-status-index"\s*\n\s*hash_key\s*=\s*"gsi1pk"/.test(ddb));
  assert.ok(read("../lambda_src/simulator/index.mjs").includes('IndexName: "lead-status-index"'));
});

test("discoveredTenants: enabled rows only, malformed rows ignored, de-duplicated", () => {
  const rows = [
    { team_id: "A", enabled: true, sim_team_id: "A-SIM" },
    { team_id: "B", enabled: false },
    { team_id: "C", enabled: true },
    { enabled: true },
    { team_id: "A", enabled: true, sim_team_id: "A-SIM" },
    null,
  ];
  assert.deepEqual(simTenant.discoveredTenants(rows), [
    { realTeamId: "A", simTeamId: "A-SIM", profile: "team" },
    { realTeamId: "C", simTeamId: "C-SIM", profile: "team" },
  ]);
  assert.deepEqual(simTenant.discoveredTenants(), []);
});

test("discoveredTenants: a Solo row yields the -SIM-SOLO sibling next to the Team one; profile from the field, else the sort key", () => {
  const rows = [
    { team_id: "A", enabled: true, SK: "SIMCONFIG", profile: "team" },
    { team_id: "A", enabled: true, SK: "SIMCONFIG#SOLO", profile: "solo" },
    { team_id: "B", enabled: true, SK: "SIMCONFIG#SOLO" },                     // pre-field row: profile read off the key
    { team_id: "C", enabled: true, SK: "SIMCONFIG#SOLO", profile: "garbage" }, // malformed field: the key decides
    { team_id: "D", enabled: true, SK: "SIMCONFIG", profile: "solo", sim_team_id: "D-SIM-SOLO" },  // explicit sibling id wins
    { team_id: "E", enabled: false, SK: "SIMCONFIG#SOLO", profile: "solo" },   // opted out: not generated
    { team_id: "A", enabled: true, SK: "SIMCONFIG#SOLO", profile: "solo" },    // duplicate
  ];
  assert.deepEqual(simTenant.discoveredTenants(rows), [
    { realTeamId: "A", simTeamId: "A-SIM", profile: "team" },
    { realTeamId: "A", simTeamId: "A-SIM-SOLO", profile: "solo" },
    { realTeamId: "B", simTeamId: "B-SIM-SOLO", profile: "solo" },
    { realTeamId: "C", simTeamId: "C-SIM-SOLO", profile: "solo" },
    { realTeamId: "D", simTeamId: "D-SIM-SOLO", profile: "solo" },
  ]);
  assert.equal(simTenant.profileOfConfigRow(null), "team");
  assert.equal(simTenant.profileOfConfigRow({ SK: "SIMCONFIG" }), "team");
  assert.equal(simTenant.profileOfConfigRow({ SK: "SIMCONFIG#SOLO" }), "solo");
});

test("tickTeams: siblings first, tfvars ids simulated in place, manual event.teamIds filters", () => {
  const discovered = [{ realTeamId: "A", simTeamId: "A-SIM" }];
  assert.deepEqual(simTenant.tickTeams({ discovered, envIds: ["Z", "A-SIM"] }),
    [{ teamId: "A-SIM", realTeamId: "A", profile: "team" }, { teamId: "Z", realTeamId: null, profile: "team" }]);
  assert.deepEqual(simTenant.tickTeams({ discovered, envIds: ["Z"], requested: ["Z"] }), [{ teamId: "Z", realTeamId: null, profile: "team" }]);
  // Both siblings of one login are separate work items with their own profile; tfvars ids are always Team-shaped.
  const two = [{ realTeamId: "A", simTeamId: "A-SIM", profile: "team" }, { realTeamId: "A", simTeamId: "A-SIM-SOLO", profile: "solo" }];
  assert.deepEqual(simTenant.tickTeams({ discovered: two, envIds: [] }),
    [{ teamId: "A-SIM", realTeamId: "A", profile: "team" }, { teamId: "A-SIM-SOLO", realTeamId: "A", profile: "solo" }]);
  assert.deepEqual(simTenant.tickTeams({ discovered: two, requested: ["A-SIM-SOLO"] }), [{ teamId: "A-SIM-SOLO", realTeamId: "A", profile: "solo" }]);
  assert.equal(simTenant.tickTeams({ discovered: [{ realTeamId: "A", simTeamId: "A-SIM", profile: "weird" }] })[0].profile, "team");
  assert.deepEqual(simTenant.tickTeams({ discovered, envIds: ["Z"], requested: [] }).length, 2);
  assert.deepEqual(simTenant.tickTeams({}), []);
});

test("simTenantMetaFrom: an ordinary simulated tenant copied from the real profile, never a real number", () => {
  const real = { team_id: "A", plan: "team", broker_name: "K", brokerage_name: "KB", agent_name: "Ag", ai_persona_name: "Sarah", max_agents: 2, broker_email: "k@x.com", twilio_number: "+15125550100", fub_api_key: "secret", stripe_subscription_id: "sub_1" };
  const m = simTenant.simTenantMetaFrom(real, "A-SIM", 1_700_000_000_000);
  assert.equal(m.PK, "TEAM#A-SIM"); assert.equal(m.SK, "METADATA"); assert.equal(m.team_id, "A-SIM");
  assert.equal(m.simulated, true); assert.equal(m.simulated_from, "A");
  assert.equal(m.onboarding_complete, true); assert.equal(m.subscription_status, "active");
  assert.equal(m.broker_name, "K"); assert.equal(m.brokerage_name, "KB"); assert.equal(m.agent_name, "Ag");
  assert.equal(m.max_agents, SIM_AGENTS.length);
  assert.deepEqual(m.fub_intake_sources, SIM_INTAKE_SOURCES);
  assert.match(m.twilio_number, /^\+1500555/);
  assert.equal(m.created_at, 1_700_000_000);
  for (const k of ["fub_api_key", "fub_oauth_credentials", "stripe_subscription_id", "stripe_customer_id", "twilio_number_sid"]) assert.equal(k in m, false, k);
  assert.equal(m.sim_profile, "team"); assert.equal("broker_phone" in m, false, "Team sibling never carries a broker phone");
  const bare = simTenant.simTenantMetaFrom({}, "B-SIM", 0);
  assert.equal(bare.plan, "team"); assert.equal(bare.max_agents, SIM_AGENTS.length); assert.equal(bare.simulated_from, null);
  assert.equal(bare.broker_name, SIM_BROKER.name);
});

test("simTenantMetaFrom (solo): the facts a real Solo customer has — plan solo, one seat, broker phone — fictional, never the broker's real mobile", () => {
  const real = { team_id: "A", plan: "team", broker_name: "K", broker_phone: "+15125550123", max_agents: 6, twilio_number: "+15125550100", fub_api_key: "secret" };
  const m = simTenant.simTenantMetaFrom(real, "A-SIM-SOLO", 1_700_000_000_000, { profile: "solo" });
  assert.equal(m.PK, "TEAM#A-SIM-SOLO"); assert.equal(m.team_id, "A-SIM-SOLO"); assert.equal(m.simulated, true); assert.equal(m.simulated_from, "A");
  assert.equal(m.sim_profile, "solo");
  assert.equal(m.plan, "solo", "the real tenant's plan is overridden: the sibling IS the Solo profile");
  assert.equal(m.max_agents, 1, "one seat, whatever the real tenant has");
  assert.equal(m.broker_phone, SIM_BROKER.phone_number, "routing/handoff.mjs brokerAsImplicitAgent needs a phone");
  assert.ok(isFictionalNumber(m.broker_phone)); assert.notEqual(m.broker_phone, real.broker_phone);
  assert.equal(m.broker_name, "K", "the broker's own name is kept so the dashboard reads naturally");
  assert.match(m.twilio_number, /^\+1500555/); assert.notEqual(m.twilio_number, real.twilio_number);
  assert.equal("fub_api_key" in m, false);
  // The Team sibling of the same real tenant differs exactly in the plan facts.
  const t = simTenant.simTenantMetaFrom(real, "A-SIM", 1_700_000_000_000, { profile: "team" });
  assert.equal(t.plan, "team"); assert.equal(t.max_agents, 6); assert.equal("broker_phone" in t, false);
  // Unknown or missing profile = Team.
  assert.equal(simTenant.simTenantMetaFrom(real, "A-SIM", 0, { profile: "x" }).plan, "team");
  assert.equal(simTenant.simTenantMetaFrom(real, "A-SIM", 0, {}).plan, "team");
  assert.equal(simTenant.simTenantMetaFrom({}, "B-SIM-SOLO", 0, { profile: "solo" }).max_agents, 1);
});

// ── Contracts: Lambda wiring and pages ───────────────────────────────────────
const dash = read("../lambda_src/dashboard/index.mjs");
test("dashboard: the view is resolved before the tenant role is assumed, and the opt-in route exists", () => {
  const iResolve = dash.indexOf("resolveView({");
  const iAssume  = dash.indexOf("const doc = await tenantClient(teamId)");
  assert.ok(iResolve > 0 && iAssume > iResolve, "resolveView must run before tenantClient");
  assert.ok(dash.includes('route === "POST /v1/team/mock"'));
  assert.ok(dash.includes('process.env.ENVIRONMENT === "prod") return json(404, { error: "mock_unavailable" })'), "opt-in refused in prod");
  assert.ok(dash.includes('json(409, { error: "not_in_mock_view"'));
  assert.ok(dash.includes('json(404, { error: "mock_unavailable" })'));
  assert.ok(dash.includes("ENVIRONMENT"), "reads the environment common_env sets");
  assert.ok(read("../lambda.tf").includes("ENVIRONMENT          = var.environment"));
});

test("dashboard: the opt-in writes the row of the requested profile and team/status reports both profiles", () => {
  assert.ok(dash.includes("SK: simConfigSkFor(v.profile)"), "the opt-in must read/write the requested profile's row, not always SIMCONFIG");
  assert.ok(dash.includes("profile: v.profile"), "the written row carries the profile");
  assert.ok(dash.includes("async function mockConfigs(doc, teamId, overrides = {})"));
  assert.ok(dash.includes("MOCK_PROFILES.map("), "one read per profile");
  assert.ok(dash.includes("mockStatusFields({ view, realTeamId, profile, configs: mockConfigsKnown ?? (await mockConfigs(doc, teamId, {})) })"), "team/status carries mock_profiles");
  assert.ok(dash.includes("const realDoc = await tenantClient(realTeamId)"), "in mock view the opt-in rows are read through the REAL tenant's role");
  assert.equal(/SIMCONFIG_SK\b/.test(dash), false, "no hard-coded Team sort key left in the handler");
  assert.ok(dash.includes('const profile = mv.profile ?? "team"'));
});

test("pages load view.js before their inline script and hand it team/status", () => {
  for (const p of ["index.html", "metrics.html", "team.html"]) {
    const html = read(`../../code/dashboard/${p}`);
    const iView = html.indexOf('<script src="/dashboard/view.js"></script>');
    const iInline = html.indexOf("<script>", iView);
    assert.ok(iView > 0, `${p}: view.js missing`);
    assert.ok(iInline > iView, `${p}: inline script before view.js`);
    assert.ok(html.includes("ATView.onStatus("), `${p}: does not hand status to the switch`);
  }
});

test("view.js: dev hosts only, rewrites only dashboard API calls, never the session or opt-in calls, no dynamic innerHTML", () => {
  const js = read("../../code/dashboard/view.js");
  assert.ok(js.includes("/(^|\\.)dev\\.appointmentturn\\.com$/i.test(location.hostname)"));
  assert.ok(js.includes("if (!IS_DEV)"), "non-dev hosts must bail out");
  assert.ok(js.includes("api\\.dev\\.appointmentturn\\.com\\/v1\\/"));
  assert.ok(js.includes("'/v1/session/'") && js.includes("'/v1/team/mock'"));
  assert.ok(js.includes("searchParams.set('view', 'mock')"));
  assert.equal(/innerHTML/.test(js), false);
  assert.ok(js.includes("localStorage.getItem(KEY)"));
});

test("view.js: Solo | Team profile switch lives inside the dev-only block, only in mock view, and sends profile=solo only then", () => {
  const js = read("../../code/dashboard/view.js");
  const iDev = js.indexOf("if (!IS_DEV)");
  for (const needle of ["var PKEY = 'at_profile'", "localStorage.getItem(PKEY)", "searchParams.set('profile', 'solo')", "'Plan profile'", "JSON.stringify({ enabled: true, profile: p })", "mock_profiles"]) {
    const at = js.indexOf(needle);
    assert.ok(at > iDev, `${needle}: missing or outside the dev-only block`);
  }
  // The query parameter is added only in mock view for the Solo profile; the Team sibling keeps the original URL.
  assert.ok(js.includes("if (profile === 'solo' && !u.searchParams.has('profile')) u.searchParams.set('profile', 'solo')"));
  assert.ok(/if \(view === 'mock'\) \{[\s\S]*?searchParams\.set\('profile', 'solo'\)/.test(js), "profile rewrite must sit inside the mock-view branch");
  // The profile segment is hidden outside mock view and clicks are refused there.
  assert.ok(js.includes("els.pseg.classList.toggle('hidden', view !== 'mock')"));
  assert.ok(js.includes("if (view !== 'mock' || p === profile) return;"));
  // A Solo sibling that does not exist yet falls back to real data AND the Team profile (no loop into an empty page).
  assert.ok(js.includes("setProfile('team');") && js.includes("'?mock=pending&profile='"));
  // Unknown stored values read as Team; non-dev hosts expose no profile at all.
  assert.ok(js.includes("localStorage.getItem(PKEY) === 'solo' ? 'solo' : 'team'"));
  assert.ok(js.includes("window.ATView = { view: 'real', profile: null, onStatus: function () {} }; return;"));
  assert.equal(/innerHTML/.test(js), false);
});

test("pages: the simulated-data banner names the mock profile in use (textContent only)", () => {
  for (const p of ["index.html", "metrics.html", "team.html"]) {
    const html = read(`../../code/dashboard/${p}`);
    assert.ok(html.includes("status.mock_profile === 'solo' ? 'Solo profile"), `${p}: banner does not name the Solo profile`);
    assert.ok(html.includes("'Team profile: four mock agents in rotation'"), `${p}: banner does not name the Team profile`);
    assert.ok(html.includes("if (on && status.view === 'mock') b.textContent ="), `${p}: profile text only for the mock view, via textContent`);
    assert.equal(/sim-banner[^\n]*innerHTML/.test(html), false, p);
  }
});

test("team.html: a failed PATCH (network/CORS) re-enables the switch and tells the broker", () => {
  const html = read("../../code/dashboard/team.html");
  assert.ok(/async function api\(method, path, body\)\{\s*let r;\s*try \{/.test(html), "api() must catch fetch rejections");
  assert.ok(html.includes("return { status: 0, ok: false, data: { error: 'network' } }"));
  assert.ok(html.includes("network: 'The request did not reach the server"));
  assert.ok(/finally \{ sw\.disabled = false; \}/.test(html), "toggle must re-enable the switch on failure");
});

test("apigateway.tf: PATCH is a CORS-allowed method (rotation toggle) and the opt-in route is registered", () => {
  const tf = read("../apigateway.tf");
  assert.match(tf, /allow_methods\s*=\s*\[[^\]]*"PATCH"[^\]]*\]/, "browser preflight for PATCH /v1/agents/{agentId} needs PATCH in allow_methods");
  assert.ok(tf.includes('"POST /v1/team/mock"'), "POST /v1/team/mock missing from dashboard_routes");
});
