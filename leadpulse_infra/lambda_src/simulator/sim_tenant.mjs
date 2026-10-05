/**
 * Mock sibling tenants (pure, unit-tested). A broker opts in from the dev
 * dashboard (POST /v1/team/mock → TEAM#<id>/SIMCONFIG, gsi1pk = SIMCONFIG);
 * the simulator discovers those rows with one Query on lead-status-index and
 * creates TEAM#<id>-SIM as an ordinary tenant whose METADATA says
 * simulated:true. Constants mirror dashboard/mock_view.mjs (contract test).
 */
import { SIM_INTAKE_SOURCES, SIM_BROKERAGE, SIM_AGENTS, fictionalTeamNumber } from "./personas.mjs";

export const SIMCONFIG_SK = "SIMCONFIG";
export const SIMCONFIG_GSI_PK = "SIMCONFIG";
export const SIM_TEAM_SUFFIX = "-SIM";
export const simTeamIdFor = (teamId) => `${teamId}${SIM_TEAM_SUFFIX}`;

/** SIMCONFIG rows → [{ realTeamId, simTeamId }] for enabled rows; ignores malformed rows. */
export function discoveredTenants(rows = []) {
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r || r.enabled !== true || typeof r.team_id !== "string" || !r.team_id) continue;
    const simTeamId = typeof r.sim_team_id === "string" && r.sim_team_id ? r.sim_team_id : simTeamIdFor(r.team_id);
    if (seen.has(simTeamId)) continue;
    seen.add(simTeamId);
    out.push({ realTeamId: r.team_id, simTeamId });
  }
  return out;
}

/** The tick's work list: sibling tenants first, then the tfvars list (simulated in place). */
export function tickTeams({ discovered = [], envIds = [], requested = null } = {}) {
  const all = [];
  const seen = new Set();
  for (const d of discovered) { if (!seen.has(d.simTeamId)) { seen.add(d.simTeamId); all.push({ teamId: d.simTeamId, realTeamId: d.realTeamId }); } }
  for (const id of envIds)    { if (!seen.has(id)) { seen.add(id); all.push({ teamId: id, realTeamId: null }); } }
  if (Array.isArray(requested) && requested.length) return all.filter((t) => requested.includes(t.teamId));
  return all;
}

/** METADATA for a brand-new sibling, copied from the real tenant's profile. */
export function simTenantMetaFrom(real = {}, simTeamId, nowMs = Date.now()) {
  const nowS = Math.floor(nowMs / 1000);
  return {
    PK: `TEAM#${simTeamId}`, SK: "METADATA",
    team_id: simTeamId,
    simulated: true,
    simulated_from: real.team_id ?? null,
    simulated_since: nowMs,
    plan: real.plan ?? "team",
    subscription_status: "active",
    onboarding_complete: true,
    broker_name:     real.broker_name     ?? "Dana Whitfield",
    broker_email:    real.broker_email    ?? null,
    brokerage_name:  real.brokerage_name  ?? SIM_BROKERAGE,
    agent_name:      real.agent_name      ?? null,
    ai_persona_name: real.ai_persona_name ?? "Sarah",
    max_agents: Math.max(Number(real.max_agents) || 0, SIM_AGENTS.length),
    crm_type: "fub",
    // Reads as connected in the dashboard; the worker and crm_sync branch on
    // `simulated` before they ever look at the auth method.
    fub_auth_method: "simulated",
    fub_connected_at: nowS,
    fub_intake_sources: [...SIM_INTAKE_SOURCES],
    twilio_number: fictionalTeamNumber(simTeamId),
    leads_received_total: 0,
    created_at: nowS,
    updated_at: nowS,
  };
}
