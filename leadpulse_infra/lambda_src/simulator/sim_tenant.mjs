/**
 * Mock sibling tenants (pure, unit-tested). A broker opts in from the dev
 * dashboard (POST /v1/team/mock → TEAM#<id>/SIMCONFIG for the Team profile,
 * TEAM#<id>/SIMCONFIG#SOLO for the Solo profile; both gsi1pk = SIMCONFIG);
 * the simulator discovers those rows with one Query on lead-status-index and
 * creates the sibling as an ordinary tenant whose METADATA says simulated:true.
 *
 * Profiles (dashboard Solo | Team switch, mock view only):
 *   team  TEAM#<id>-SIM       plan "team", four mock agents in rotation
 *   solo  TEAM#<id>-SIM-SOLO  plan "solo", one seat, EMPTY roster, broker_phone
 *                             set, so routing takes its real SOLO_BROKER path
 *                             and the broker persona claims the handoffs.
 * Constants mirror dashboard/mock_view.mjs (contract test).
 */
import { SIM_INTAKE_SOURCES, SIM_BROKERAGE, SIM_AGENTS, SIM_BROKER, fictionalTeamNumber } from "./personas.mjs";

export const SIMCONFIG_SK = "SIMCONFIG";
export const SIMCONFIG_SOLO_SK = "SIMCONFIG#SOLO";
export const SIMCONFIG_GSI_PK = "SIMCONFIG";
export const SIM_TEAM_SUFFIX = "-SIM";
export const SIM_SOLO_SUFFIX = "-SIM-SOLO";
export const MOCK_PROFILES = Object.freeze(["team", "solo"]);
export const DEFAULT_PROFILE = "team";

export function normalizeProfile(v) {
  if (typeof v !== "string") return null;   // ["solo"] would coerce to "solo": strings only
  const s = v.trim().toLowerCase();
  return MOCK_PROFILES.includes(s) ? s : null;
}
export const simTeamIdFor = (teamId, profile = DEFAULT_PROFILE) =>
  `${teamId}${normalizeProfile(profile) === "solo" ? SIM_SOLO_SUFFIX : SIM_TEAM_SUFFIX}`;

/** Profile of a SIMCONFIG row: its `profile` field, else its sort key, else Team. */
export function profileOfConfigRow(r) {
  return normalizeProfile(r?.profile) ?? (r?.SK === SIMCONFIG_SOLO_SK ? "solo" : DEFAULT_PROFILE);
}

/** SIMCONFIG rows → [{ realTeamId, simTeamId, profile }] for enabled rows; ignores malformed rows. */
export function discoveredTenants(rows = []) {
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r || r.enabled !== true || typeof r.team_id !== "string" || !r.team_id) continue;
    const profile = profileOfConfigRow(r);
    const simTeamId = typeof r.sim_team_id === "string" && r.sim_team_id ? r.sim_team_id : simTeamIdFor(r.team_id, profile);
    if (seen.has(simTeamId)) continue;
    seen.add(simTeamId);
    out.push({ realTeamId: r.team_id, simTeamId, profile });
  }
  return out;
}

/** The tick's work list: sibling tenants first, then the tfvars list (simulated in place, Team shape). */
export function tickTeams({ discovered = [], envIds = [], requested = null } = {}) {
  const all = [];
  const seen = new Set();
  for (const d of discovered) { if (!seen.has(d.simTeamId)) { seen.add(d.simTeamId); all.push({ teamId: d.simTeamId, realTeamId: d.realTeamId, profile: normalizeProfile(d.profile) ?? DEFAULT_PROFILE }); } }
  for (const id of envIds)    { if (!seen.has(id)) { seen.add(id); all.push({ teamId: id, realTeamId: null, profile: DEFAULT_PROFILE }); } }
  if (Array.isArray(requested) && requested.length) return all.filter((t) => requested.includes(t.teamId));
  return all;
}

/**
 * METADATA for a brand-new sibling, copied from the real tenant's profile.
 * The Solo profile overrides the plan facts a real Solo customer would have
 * (plan, one seat, broker phone); the Team profile keeps the original shape.
 */
export function simTenantMetaFrom(real = {}, simTeamId, nowMs = Date.now(), { profile = DEFAULT_PROFILE } = {}) {
  const nowS = Math.floor(nowMs / 1000);
  const solo = normalizeProfile(profile) === "solo";
  return {
    PK: `TEAM#${simTeamId}`, SK: "METADATA",
    team_id: simTeamId,
    simulated: true,
    simulated_from: real.team_id ?? null,
    simulated_since: nowMs,
    sim_profile: solo ? "solo" : "team",
    plan: solo ? "solo" : (real.plan ?? "team"),
    subscription_status: "active",
    onboarding_complete: true,
    broker_name:     real.broker_name     ?? SIM_BROKER.name,
    broker_email:    real.broker_email    ?? null,
    brokerage_name:  real.brokerage_name  ?? SIM_BROKERAGE,
    agent_name:      real.agent_name      ?? null,
    ai_persona_name: real.ai_persona_name ?? "Sarah",
    max_agents: solo ? 1 : Math.max(Number(real.max_agents) || 0, SIM_AGENTS.length),
    // Solo: the broker IS the routing target (routing/handoff.mjs brokerAsImplicitAgent
    // needs a phone); always the fictional one, never the broker's real mobile.
    ...(solo ? { broker_phone: SIM_BROKER.phone_number } : {}),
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
