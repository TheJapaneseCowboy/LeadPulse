/**
 * Dev mock view (pure, unit-tested). One broker login, two tenants:
 *
 *   real  → TEAM#<id>           the broker's own data
 *   mock  → TEAM#<id>-SIM       a sibling tenant the dev simulator fills with
 *                               mock agents, leads and conversations
 *
 * The dashboard picks the tenant per request from `?view=mock`, then assumes
 * the tenant-data role with THAT tenant id as the session tag, so IAM
 * LeadingKeys scope every read and write to the chosen partition exactly as
 * for a real tenant. No product Lambda knows about the view; the sibling is an
 * ordinary tenant whose METADATA carries simulated:true (sms_provider.mjs,
 * sim_store.mjs route its traffic to captures instead of Twilio / FUB).
 *
 * Opting in writes TEAM#<id> / SIMCONFIG. The row carries gsi1pk = "SIMCONFIG"
 * so the simulator discovers opted-in tenants with one Query on
 * lead-status-index (no Scan, no tfvars edit, no redeploy per tenant).
 *
 * Prod: the simulator does not exist there (simulator_enabled = false), so a
 * sibling can never be created; resolveView refuses the mock view outright so
 * nothing in prod even assumes the role for a -SIM tenant.
 */
export const MOCK_VIEW = "mock";
export const REAL_VIEW = "real";
export const SIM_TEAM_SUFFIX = "-SIM";
export const SIMCONFIG_SK = "SIMCONFIG";
export const SIMCONFIG_GSI_PK = "SIMCONFIG";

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

export const simTeamIdFor = (teamId) => `${teamId}${SIM_TEAM_SUFFIX}`;
export const isSimTeamId  = (teamId) => typeof teamId === "string" && teamId.endsWith(SIM_TEAM_SUFFIX);

/** Decide which tenant a request runs against. Never `mock` in prod or for a blocked route. */
export function resolveView({ query, environment, route, teamId } = {}) {
  const wanted = String(query?.view ?? "").toLowerCase() === MOCK_VIEW;
  const allowed = environment !== "prod" && !isSimTeamId(teamId);
  if (!wanted || !allowed) return { view: REAL_VIEW, teamId, realTeamId: teamId, blocked: false };
  if (MOCK_BLOCKED_ROUTES.has(route)) return { view: MOCK_VIEW, teamId: simTeamIdFor(teamId), realTeamId: teamId, blocked: true };
  return { view: MOCK_VIEW, teamId: simTeamIdFor(teamId), realTeamId: teamId, blocked: false };
}

/** The opt-in row on the REAL tenant partition (written through the tenant role). */
export function simConfigItem({ teamId, enabled, nowMs = Date.now(), previous = null } = {}) {
  const item = {
    PK: `TEAM#${teamId}`, SK: SIMCONFIG_SK,
    team_id: teamId, sim_team_id: simTeamIdFor(teamId),
    enabled: enabled === true,
    gsi1pk: SIMCONFIG_GSI_PK, gsi1sk: teamId,
    requested_at: previous?.requested_at ?? nowMs,
    updated_at: nowMs,
  };
  if (previous?.ready_at) item.ready_at = previous.ready_at;
  return item;
}

/** Fields team/status adds so the page switch knows whether mock data exists yet. */
export function mockStatusFields({ view, realTeamId, config } = {}) {
  return {
    view,
    real_team_id: realTeamId,
    mock_team_id: simTeamIdFor(realTeamId),
    mock_enabled: config?.enabled === true,
    mock_ready:   Boolean(config?.ready_at),
  };
}

export function validateMockBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_body" };
  if (typeof body.enabled !== "boolean") return { ok: false, error: "enabled_required" };
  return { ok: true, enabled: body.enabled };
}
