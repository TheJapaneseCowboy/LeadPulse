/**
 * Dev mock view (pure, unit-tested). One broker login, three tenants:
 *
 *   real          → TEAM#<id>           the broker's own data
 *   mock, team    → TEAM#<id>-SIM       a sibling the dev simulator fills with
 *                                        the TEAM shape: four mock agents,
 *                                        rotation, claims, leaderboard
 *   mock, solo    → TEAM#<id>-SIM-SOLO  a sibling with the SOLO shape: plan
 *                                        solo, one seat, empty roster, the
 *                                        broker takes every handoff
 *
 * The dashboard picks the tenant per request from `?view=mock` (and
 * `&profile=solo` for the Solo sibling), then assumes the tenant-data role
 * with THAT tenant id as the session tag, so IAM LeadingKeys scope every read
 * and write to the chosen partition exactly as for a real tenant. No product
 * Lambda knows about the view or the profile: each sibling is an ordinary
 * tenant whose METADATA carries simulated:true (sms_provider.mjs,
 * sim_store.mjs route its traffic to captures instead of Twilio / FUB), and
 * the Solo sibling differs from the Team one only by the same data a real Solo
 * customer would have (plan, max_agents, no roster, broker_phone).
 *
 * Opting in writes TEAM#<id> / SIMCONFIG (Team) or TEAM#<id> / SIMCONFIG#SOLO
 * (Solo). Both rows carry gsi1pk = "SIMCONFIG" so the simulator discovers
 * opted-in tenants with one Query on lead-status-index (no Scan, no tfvars
 * edit, no redeploy per tenant).
 *
 * Prod: the simulator does not exist there (simulator_enabled = false), so a
 * sibling can never be created; resolveView refuses the mock view outright so
 * nothing in prod even assumes the role for a -SIM tenant.
 */
export const MOCK_VIEW = "mock";
export const REAL_VIEW = "real";
export const SIM_TEAM_SUFFIX = "-SIM";
export const SIM_SOLO_SUFFIX = "-SIM-SOLO";
export const SIMCONFIG_SK = "SIMCONFIG";
export const SIMCONFIG_SOLO_SK = "SIMCONFIG#SOLO";
export const SIMCONFIG_GSI_PK = "SIMCONFIG";

/** Mock profiles: the plan shape a sibling is generated with. */
export const MOCK_PROFILES = Object.freeze(["team", "solo"]);
export const DEFAULT_PROFILE = "team";

/** Routes that must never run against the mock tenant (money, CRM, deletion, opt-in itself). */
export const MOCK_BLOCKED_ROUTES = Object.freeze(new Set([
  "GET /v1/billing",
  "POST /v1/billing",
  "PUT /v1/config/crm",
  "POST /v1/agents/import",
  "POST /v1/account/delete",
  "POST /v1/team/mock",
  "GET /v1/team/registration",  // A2P 10DLC registration: a real brand, a real EIN, never for the mock tenant
  "POST /v1/team/registration",
]));

/** "solo" | "team" for a known profile string (any case); null for anything else. */
export function normalizeProfile(v) {
  if (typeof v !== "string") return null;   // ["solo"] would coerce to "solo": strings only
  const s = v.trim().toLowerCase();
  return MOCK_PROFILES.includes(s) ? s : null;
}

export const simTeamIdFor = (teamId, profile = DEFAULT_PROFILE) =>
  `${teamId}${normalizeProfile(profile) === "solo" ? SIM_SOLO_SUFFIX : SIM_TEAM_SUFFIX}`;
export const isSimTeamId  = (teamId) => typeof teamId === "string" && (teamId.endsWith(SIM_TEAM_SUFFIX) || teamId.endsWith(SIM_SOLO_SUFFIX));

/** The opt-in row's sort key per profile; the Team row keeps the original key. */
export const simConfigSkFor = (profile = DEFAULT_PROFILE) => (normalizeProfile(profile) === "solo" ? SIMCONFIG_SOLO_SK : SIMCONFIG_SK);

/** Decide which tenant a request runs against. Never `mock` in prod or for a blocked route. */
export function resolveView({ query, environment, route, teamId } = {}) {
  const wanted = String(query?.view ?? "").toLowerCase() === MOCK_VIEW;
  const allowed = environment !== "prod" && !isSimTeamId(teamId);
  // An unknown profile falls back to Team rather than to a tenant id nobody generates.
  const profile = normalizeProfile(query?.profile) ?? DEFAULT_PROFILE;
  if (!wanted || !allowed) return { view: REAL_VIEW, teamId, realTeamId: teamId, profile: null, blocked: false };
  const simTeamId = simTeamIdFor(teamId, profile);
  if (MOCK_BLOCKED_ROUTES.has(route)) return { view: MOCK_VIEW, teamId: simTeamId, realTeamId: teamId, profile, blocked: true };
  return { view: MOCK_VIEW, teamId: simTeamId, realTeamId: teamId, profile, blocked: false };
}

/** The opt-in row on the REAL tenant partition (written through the tenant role). */
export function simConfigItem({ teamId, enabled, nowMs = Date.now(), previous = null, profile = DEFAULT_PROFILE } = {}) {
  const p = normalizeProfile(profile) ?? DEFAULT_PROFILE;
  const item = {
    PK: `TEAM#${teamId}`, SK: simConfigSkFor(p),
    team_id: teamId, sim_team_id: simTeamIdFor(teamId, p),
    profile: p,
    enabled: enabled === true,
    gsi1pk: SIMCONFIG_GSI_PK, gsi1sk: p === DEFAULT_PROFILE ? teamId : `${teamId}#${p}`,
    requested_at: previous?.requested_at ?? nowMs,
    updated_at: nowMs,
  };
  if (previous?.ready_at) item.ready_at = previous.ready_at;
  return item;
}

/**
 * Fields team/status adds so the page switch knows whether mock data exists
 * yet. `config` is the opt-in row of the profile in use (Team by default);
 * `configs` optionally carries both rows keyed by profile so the switch can
 * show each profile's state without another request.
 */
export function mockStatusFields({ view, realTeamId, config, profile = DEFAULT_PROFILE, configs = null } = {}) {
  const p = normalizeProfile(profile) ?? DEFAULT_PROFILE;
  const rows = { ...(configs ?? {}) };
  if (config !== undefined && rows[p] === undefined) rows[p] = config;
  const profiles = {};
  for (const name of MOCK_PROFILES) {
    const c = rows[name] ?? null;
    profiles[name] = { team_id: simTeamIdFor(realTeamId, name), enabled: c?.enabled === true, ready: Boolean(c?.ready_at) };
  }
  return {
    view,
    real_team_id: realTeamId,
    mock_team_id: simTeamIdFor(realTeamId, p),
    mock_enabled: profiles[p].enabled,
    mock_ready:   profiles[p].ready,
    mock_profile: p,
    mock_profiles: profiles,
  };
}

/** POST /v1/team/mock body: { enabled: boolean, profile?: "team" | "solo" }. */
export function validateMockBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_body" };
  if (typeof body.enabled !== "boolean") return { ok: false, error: "enabled_required" };
  if (body.profile !== undefined && normalizeProfile(body.profile) === null) return { ok: false, error: "profile_invalid" };
  return { ok: true, enabled: body.enabled, profile: normalizeProfile(body.profile) ?? DEFAULT_PROFILE };
}
