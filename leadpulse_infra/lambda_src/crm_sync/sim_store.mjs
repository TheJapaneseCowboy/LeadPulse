/**
 * Simulated CRM store — pure, dependency-free, byte-copied into fub_lead_worker
 * and crm_sync (drift-guarded in tests/simulator_providers.test.mjs).
 *
 * A dev-simulator tenant (METADATA.simulated = true) has no Follow Up Boss
 * account. Everything the product would read from FUB (people, text messages)
 * lives under TEAM#<id>#SIM, and everything it would write to FUB (events,
 * notes, text-log entries, appointments) is appended to the same partition as
 * TIMELINE rows. The product's call sites are unchanged: the FUB client simply
 * resolves against this partition when the tenant is simulated. Product code
 * is identical in dev and prod; prod has no simulated tenants.
 */

export const SIM_TTL_S = 90 * 86_400;

export function simPK(teamId) {
  return `TEAM#${teamId}#SIM`;
}

/** FUB resource kinds the worker fetches by id. */
export const SIM_KINDS = Object.freeze({ PERSON: "person", TEXT: "textMessage" });

export function simResourceKey(teamId, kind, id) {
  const prefix = kind === SIM_KINDS.TEXT ? "TEXT" : "PERSON";
  return { PK: simPK(teamId), SK: `${prefix}#${String(id)}` };
}

/** A mock FUB person, stored as FUB would return it from GET /v1/people/{id}. */
export function simPersonItem({ teamId, person, nowMs = Date.now() } = {}) {
  if (!person || person.id == null) throw new Error("simPersonItem: person.id required");
  return {
    ...simResourceKey(teamId, SIM_KINDS.PERSON, person.id),
    team_id:    teamId,
    kind:       SIM_KINDS.PERSON,
    resource:   person,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + SIM_TTL_S,
  };
}

/** A mock FUB text message (GET /v1/textMessages/{id} shape). */
export function simTextItem({ teamId, text, nowMs = Date.now() } = {}) {
  if (!text || text.id == null) throw new Error("simTextItem: text.id required");
  return {
    ...simResourceKey(teamId, SIM_KINDS.TEXT, text.id),
    team_id:    teamId,
    kind:       SIM_KINDS.TEXT,
    resource:   text,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + SIM_TTL_S,
  };
}

/** Classify a FUB write URL into the timeline entry kind. */
export function timelineKindFromUrl(url) {
  const path = String(url ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
  if (path.endsWith("/events"))       return "event";
  if (path.endsWith("/textMessages")) return "text";
  if (path.endsWith("/appointments")) return "appointment";
  if (path.endsWith("/notes"))        return "note";
  if (path.endsWith("/webhooks"))     return "webhook";
  return "other";
}

/** What a simulated FUB write would have created: one TIMELINE row. */
export function simTimelineItem({ teamId, url, body, nowMs = Date.now(), seq = 0 } = {}) {
  const iso = new Date(nowMs).toISOString();
  const kind = timelineKindFromUrl(url);
  const payload = typeof body === "string" ? safeParse(body) : (body ?? null);
  const phone = payload?.person?.phones?.[0]?.value ?? payload?.toNumber ?? payload?.fromNumber ?? null;
  return {
    PK: simPK(teamId),
    SK: `TIMELINE#${iso}#${String(seq).padStart(3, "0")}`,
    team_id:    teamId,
    kind,
    url:        String(url ?? ""),
    person_id:  payload?.personId != null ? String(payload.personId) : null,
    phone,
    payload,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + SIM_TTL_S,
  };
}

/**
 * The Response-like object a simulated FUB write returns. `id` is a positive
 * integer so crm_sync's extractFubPersonId accepts it (appointment branch).
 */
export function simFubResponse(payload) {
  const candidate = Number(payload?.personId ?? payload?.person?.id ?? payload?.id);
  const id = Number.isInteger(candidate) && candidate > 0 ? candidate : 1;
  const json = { id, simulated: true };
  return {
    ok: true,
    status: 200,
    json: async () => json,
    text: async () => JSON.stringify(json),
  };
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}
