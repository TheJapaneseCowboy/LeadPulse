import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveView, simTeamIdFor, isSimTeamId, simConfigItem, mockStatusFields, validateMockBody,
  MOCK_BLOCKED_ROUTES, SIMCONFIG_SK, SIMCONFIG_GSI_PK, SIM_TEAM_SUFFIX,
} from "../lambda_src/dashboard/mock_view.mjs";
import * as simTenant from "../lambda_src/simulator/sim_tenant.mjs";
import { SIM_AGENTS, SIM_INTAKE_SOURCES } from "../lambda_src/simulator/personas.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

// Dev real/mock switch: one broker login, the sibling tenant TEAM#<id>-SIM holds
// mock data. The dashboard assumes the tenant role for the EFFECTIVE tenant id,
// so IAM LeadingKeys ("TEAM#<tag>", "TEAM#<tag>#*") scope the request the same
// way as for a real tenant. Prod never enters the mock view.

test("resolveView: real by default, mock on ?view=mock, never in prod, never for a -SIM login", () => {
  const T = "TEAM-abc";
  assert.deepEqual(resolveView({ query: {}, environment: "dev", route: "GET /v1/metrics", teamId: T }),
    { view: "real", teamId: T, realTeamId: T, blocked: false });
  assert.deepEqual(resolveView({ query: { view: "mock" }, environment: "dev", route: "GET /v1/metrics", teamId: T }),
    { view: "mock", teamId: "TEAM-abc-SIM", realTeamId: T, blocked: false });
  assert.deepEqual(resolveView({ query: { view: "MOCK" }, environment: "staging", route: "GET /v1/leads", teamId: T }).view, "mock");
  assert.equal(resolveView({ query: { view: "mock" }, environment: "prod", route: "GET /v1/metrics", teamId: T }).view, "real");
  assert.equal(resolveView({ query: { view: "mock" }, environment: "prod", route: "GET /v1/metrics", teamId: T }).teamId, T);
  assert.equal(resolveView({ query: { view: "mock" }, environment: "dev", route: "GET /v1/metrics", teamId: "TEAM-abc-SIM" }).view, "real");
  assert.equal(resolveView({ query: undefined, environment: undefined, route: "GET /v1/metrics", teamId: T }).view, "real");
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
});

test("team/status fields and opt-in body validation", () => {
  assert.deepEqual(mockStatusFields({ view: "real", realTeamId: "T", config: null }),
    { view: "real", real_team_id: "T", mock_team_id: "T-SIM", mock_enabled: false, mock_ready: false });
  assert.deepEqual(mockStatusFields({ view: "real", realTeamId: "T", config: { enabled: true, ready_at: 5 } }),
    { view: "real", real_team_id: "T", mock_team_id: "T-SIM", mock_enabled: true, mock_ready: true });
  assert.deepEqual(validateMockBody({ enabled: true }), { ok: true, enabled: true });
  assert.equal(validateMockBody({ enabled: "true" }).ok, false);
  assert.equal(validateMockBody(null).ok, false);
  assert.equal(validateMockBody([]).ok, false);
});

// ── Simulator side ────────────────────────────────────────────────────────────
test("simulator and dashboard agree on the SIMCONFIG contract and the sibling suffix", () => {
  assert.equal(simTenant.SIMCONFIG_SK, SIMCONFIG_SK);
  assert.equal(simTenant.SIMCONFIG_GSI_PK, SIMCONFIG_GSI_PK);
  assert.equal(simTenant.SIM_TEAM_SUFFIX, SIM_TEAM_SUFFIX);
  assert.equal(simTenant.simTeamIdFor("X"), simTeamIdFor("X"));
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
    { realTeamId: "A", simTeamId: "A-SIM" },
    { realTeamId: "C", simTeamId: "C-SIM" },
  ]);
  assert.deepEqual(simTenant.discoveredTenants(), []);
});

test("tickTeams: siblings first, tfvars ids simulated in place, manual event.teamIds filters", () => {
  const discovered = [{ realTeamId: "A", simTeamId: "A-SIM" }];
  assert.deepEqual(simTenant.tickTeams({ discovered, envIds: ["Z", "A-SIM"] }),
    [{ teamId: "A-SIM", realTeamId: "A" }, { teamId: "Z", realTeamId: null }]);
  assert.deepEqual(simTenant.tickTeams({ discovered, envIds: ["Z"], requested: ["Z"] }), [{ teamId: "Z", realTeamId: null }]);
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
  const bare = simTenant.simTenantMetaFrom({}, "B-SIM", 0);
  assert.equal(bare.plan, "team"); assert.equal(bare.max_agents, SIM_AGENTS.length); assert.equal(bare.simulated_from, null);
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
