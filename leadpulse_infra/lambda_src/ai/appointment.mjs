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
  propertyAddress = null, source = "ai_sms", gcalEventId = null, nowMs = Date.now(),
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
    gcal_event_id:    gcalEventId,   // KAN-18: set after the Google Calendar event is created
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

// ── KAN-18 (AC1): per-slot double-booking lock ───────────────────────────────
// The APPT SK is <leadId>#<start>, so its conditional put is idempotent per
// lead but lets two DIFFERENT leads book the SAME time. The slot lock keys on
// <agentId>#<start> and is written in the SAME transaction as the APPT row —
// its condition fails for the second lead, so the whole booking is rejected and
// no double-book is ever persisted.
export const SLOT_LOCK_CONDITION = "attribute_not_exists(PK) AND attribute_not_exists(SK)";

export function slotLockKey({ teamId, agentId, startISO }) {
  const start = toStrictISO(startISO);
  if (!teamId || !agentId || !start) throw new Error("slotLockKey: teamId, agentId, startISO required");
  return { PK: `TEAM#${teamId}#SLOT`, SK: `${agentId}#${start}` };
}

export function buildSlotLockItem({ teamId, agentId, startISO, leadId = null, nowMs = Date.now() } = {}) {
  const { PK, SK } = slotLockKey({ teamId, agentId, startISO });
  return {
    PK, SK,
    team_id:    teamId,
    agent_id:   agentId,
    lead_id:    leadId,
    start:      toStrictISO(startISO),
    status:     APPT_STATUS_CONFIRMED,
    created_at: new Date(nowMs).toISOString(),
    expires_at: Math.floor(nowMs / 1000) + APPT_TTL_SECONDS,
  };
}

// ── KAN-18 (AC4): existing active appointments for this lead to cancel on a
// reschedule — a confirmed NEW time for a lead who already holds a different
// CONFIRMED time. Excludes the just-booked start and any CANCELLED rows.
export function findReschedulableAppointments(items = [], { leadId, keepStartISO } = {}) {
  const keep = toStrictISO(keepStartISO);
  return (items ?? []).filter((it) =>
    it && it.lead_id === leadId &&
    String(it.status ?? "").toUpperCase() !== "CANCELLED" &&
    toStrictISO(it.start) && toStrictISO(it.start) !== keep
  );
}

// ── KAN-18 (AC2): Google Calendar event resource for the confirmed booking.
// dateTime carries the UTC instant; timeZone is the agent's zone so Google
// renders it on their calendar correctly.
export function buildCalendarEventBody({
  startISO, endISO = null, tz = "UTC", leadName = null, phone = null,
  propertyAddress = null, source = "ai_sms",
} = {}) {
  const start = toStrictISO(startISO);
  const end = toStrictISO(endISO) ?? (start ? new Date(Date.parse(start) + 30 * 60000).toISOString() : null);
  const who = leadName || phone || "lead";
  return {
    summary:     `Appointment with ${who}`,
    description: `Booked by AppointmentTurn AI in the SMS conversation (${source}).`
                 + (phone ? `\nLead phone: ${phone}` : "")
                 + (propertyAddress ? `\nProperty: ${propertyAddress}` : ""),
    location:    propertyAddress || "",
    start: { dateTime: start, timeZone: tz },
    end:   { dateTime: end,   timeZone: tz },
  };
}

// ── KAN-18 (AC3): agent booking-notification copy (SMS + email). Pure text. ──
export function buildAgentBookingSms({ leadName = null, phone = null, whenLabel, propertyAddress = null, rescheduled = false } = {}) {
  const who = leadName || phone || "a lead";
  const head = rescheduled ? "Appointment rescheduled" : "New appointment booked";
  const where = propertyAddress ? ` · ${propertyAddress}` : "";
  return `${head}: ${who} — ${whenLabel}${where}. (AppointmentTurn)`;
}

export function buildAgentBookingEmail({ leadName = null, phone = null, whenLabel, propertyAddress = null, rescheduled = false, calendarAdded = false } = {}) {
  const who  = leadName || phone || "a lead";
  const verb = rescheduled ? "rescheduled" : "booked";
  const subject = `Appointment ${verb}: ${who} — ${whenLabel}`;
  const text = [
    `Your AppointmentTurn AI just ${verb} an appointment.`,
    ``,
    `Lead: ${who}`,
    phone ? `Phone: ${phone}` : null,
    `When: ${whenLabel}`,
    propertyAddress ? `Property: ${propertyAddress}` : null,
    ``,
    calendarAdded ? `It has been added to your connected Google Calendar.` : `Connect your Google Calendar in the dashboard to have bookings added automatically.`,
    ``,
    `AppointmentTurn · Privacy: https://appointmentturn.com/subpages/legal.html#privacy · Terms: https://appointmentturn.com/subpages/legal.html#terms`,
  ].filter((l) => l !== null).join("\n");
  const html = `<p>Your AppointmentTurn AI just ${verb} an appointment.</p>`
    + `<ul><li><b>Lead:</b> ${who}</li>${phone ? `<li><b>Phone:</b> ${phone}</li>` : ""}`
    + `<li><b>When:</b> ${whenLabel}</li>${propertyAddress ? `<li><b>Property:</b> ${propertyAddress}</li>` : ""}</ul>`
    + (calendarAdded ? `<p>It has been added to your connected Google Calendar.</p>` : `<p>Connect your Google Calendar in the dashboard to have bookings added automatically.</p>`)
    // SES message-quality best practice: link Privacy + Terms from every email.
    + `<p style="font-size:12px;color:#888">AppointmentTurn · <a href="https://appointmentturn.com/subpages/legal.html#privacy">Privacy Policy</a> · <a href="https://appointmentturn.com/subpages/legal.html#terms">Terms of Service</a></p>`;
  return { subject, text, html };
}

// ── KAN-18 (AC3): who to notify. Roster rows (dashboard/roster.mjs) store the
// agent's number as `phone_number` (E.164) and may hold "" for an unset field;
// `phone` is accepted for any legacy row. Falls back to the team's broker.
function present(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function bookingAgentPhone(schedAgent, team) {
  return present(schedAgent?.phone_number) ?? present(schedAgent?.phone) ?? present(team?.broker_phone);
}

export function bookingAgentEmail(schedAgent, team) {
  return present(schedAgent?.email) ?? present(team?.broker_email);
}
