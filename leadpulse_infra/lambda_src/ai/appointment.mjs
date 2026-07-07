/**
 * Pure appointment (APPT) record schema + writer helpers (KAN-32) — node
 * builtins only, unit-testable in CI and bundled with ai/index.mjs (pattern:
 * ./filter.mjs, ./comms.mjs).
 *
 * Key shape is the one every existing reader already expects:
 *     PK = TEAM#<teamId>#APPT          (dashboard GET /v1/metrics queries this
 *                                       partition; dynamodb_main.tf documents it)
 *     SK = <leadId>#<startISO>         (deterministic per lead+time → the
 *                                       conditional put is naturally idempotent)
 *
 * index.mjs owns the actual PutCommand; everything here is data-shaping so the
 * schema, idempotency key, and conversion event are testable without AWS.
 */

export const APPT_STATUS_CONFIRMED = "CONFIRMED";

/** ConditionExpression for the idempotent writer put (same lead+time = no-op). */
export const APPT_PUT_CONDITION = "attribute_not_exists(PK) AND attribute_not_exists(SK)";

/** 180-day hot window, matching LEAD/CONV rows (KAN-69; archived to S3 on expiry). */
export const APPT_TTL_SECONDS = 15_552_000;

/** Strict ISO-8601 normalization; null when unparseable. */
export function toStrictISO(value) {
  if (value === null || value === undefined || value === "") return null;
  const d = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Deterministic key for one appointment of one lead at one time.
 * Same (teamId, leadId, start) always yields the same key — the idempotency
 * contract KAN-32 requires. Throws on an unparseable start (nothing to book).
 */
export function appointmentKey({ teamId, leadId, startISO }) {
  const start = toStrictISO(startISO);
  if (!teamId || !leadId || !start) throw new Error("appointmentKey: teamId, leadId, startISO required");
  return { PK: `TEAM#${teamId}#APPT`, SK: `${leadId}#${start}` };
}

/**
 * Full APPT item: lead + agent linkage, time, status (KAN-32 AC 1).
 * `start`/`end` use the exact spellings crm_sync/writeback.mjs
 * normalizeAppointment prefers, so the same record flows to the CRM unchanged.
 */
export function buildAppointmentItem({
  teamId, leadId, phone, leadName = null,
  agentId, agentName = null,
  startISO, endISO = null,
  propertyAddress = null, source = "ai_sms", nowMs = Date.now(),
} = {}) {
  const { PK, SK } = appointmentKey({ teamId, leadId, startISO });
  const start = toStrictISO(startISO);
  const end = toStrictISO(endISO) ?? new Date(Date.parse(start) + 30 * 60000).toISOString();
  return {
    PK, SK,
    team_id:          teamId,
    lead_id:          leadId,
    phone:            phone ?? null,
    lead_name:        leadName,
    agent_id:         agentId ?? "BROKER",
    agent_name:       agentName,
    start,
    end,
    status:           APPT_STATUS_CONFIRMED,
    source,
    property_address: propertyAddress,
    created_at:       new Date(nowMs).toISOString(),
    expires_at:       Math.floor(nowMs / 1000) + APPT_TTL_SECONDS,
  };
}

/**
 * Conversion/outcome event (KAN-32 AC 3) — the structured log record emitted
 * exactly once per (lead, time), i.e. only when the conditional put succeeds.
 */
export function buildConversionEvent(item, nowMs = Date.now()) {
  return {
    level:      "INFO",
    event:      "APPOINTMENT_BOOKED",
    conversion: true,
    teamId:     item.team_id,
    lead_id:    item.lead_id,
    agent_id:   item.agent_id,
    start:      item.start,
    ts:         nowMs,
  };
}

/**
 * Shape a written APPT item into the `appointment` payload crm_sync accepts
 * (see crm_sync/writeback.mjs normalizeAppointment — `start` is mandatory).
 */
export function toCrmAppointment(item, lead = {}) {
  if (!item?.start) return null;
  return {
    start:       item.start,
    end:         item.end ?? null,
    title:       `Appointment with ${item.lead_name ?? lead.name ?? item.phone ?? "lead"}`,
    description: `Booked by LeadPulse AI in the SMS conversation (${item.source ?? "ai_sms"}).`,
    location:    item.property_address ?? lead.property_address ?? "",
  };
}
