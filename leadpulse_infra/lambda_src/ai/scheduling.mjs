/**
 * Pure scheduling / time-negotiation helpers for the AI lambda (KAN-33) — node
 * builtins only (Intl, URLSearchParams), unit-testable in CI and bundled with
 * index.mjs (pattern: ./filter.mjs, ./comms.mjs).
 *
 * Contract with the model:
 *   - The system prompt carries AVAILABLE_SLOTS (real availability computed
 *     server-side from working hours + busy intervals — the AI never invents
 *     times) and instructs the AI to offer 2–3 of them as concrete options.
 *   - When the lead explicitly agrees to ONE listed time, the AI outputs on a
 *     new line:  SLOT_CONFIRMED: {"start":"<startISO>","end":"<endISO>"}
 *   - index.mjs parses that marker, strips its line before the output filter
 *     (so it can never reach the lead), validates the slot, and invokes the
 *     idempotent appointment writer (KAN-32).
 *   - Booking/scheduler links are prohibited by prompt AND stripped defensively
 *     from any outbound text (AC: no booking-link fallback as primary path).
 */

export const SLOT_MARKER = "SLOT_CONFIRMED:";

/** Minimum notice before the first offered slot (never offer "in 10 minutes"). */
export const MIN_NOTICE_MS = 2 * 3_600_000;

/** Degraded-mode horizon: without a candidate list, a confirmed time must land inside it. */
export const MAX_HORIZON_MS = 14 * 86_400_000;

// Sensible defaults until agents configure working hours (Sun closed).
export const DEFAULT_WORKING_HOURS = {
  0: null,
  1: { open: "09:00", close: "18:00" },
  2: { open: "09:00", close: "18:00" },
  3: { open: "09:00", close: "18:00" },
  4: { open: "09:00", close: "18:00" },
  5: { open: "09:00", close: "18:00" },
  6: { open: "10:00", close: "16:00" },
};

// ── AGENT SELECTION ──────────────────────────────────────────────────────────

/**
 * Pick the roster agent whose calendar drives the offered slots: ACTIVE agents
 * only, calendar-connected ones first, SK order for determinism. Null for an
 * empty roster (solo tenant → the broker is the implicit agent, KAN-19).
 */
export function chooseSchedulingAgent(agents = []) {
  const active = (agents ?? [])
    .filter((a) => a && a.status === "ACTIVE")
    .sort((x, y) => String(x.SK).localeCompare(String(y.SK)));
  return active.find((a) => a.gcal_credentials?.access_token) ?? active[0] ?? null;
}

// ── PROMPT SECTION ───────────────────────────────────────────────────────────

/** Human label for a slot start in the agent's timezone, e.g. "Tue, Jan 6, 9:00 AM". */
export function formatSlotLabel(startMs, tz) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit",
  }).format(new Date(startMs));
}

/**
 * System-prompt scheduling section. With slots: offer concrete options and the
 * SLOT_CONFIRMED output contract. Without slots (context unavailable): gather a
 * preference instead — but NEVER a booking link, in either mode.
 */
export function buildSchedulingSection(slots = [], tz = "America/New_York") {
  const noLinks = "NEVER send a booking, calendar, or scheduling link — you schedule the time yourself inside this conversation. ";
  if (!slots.length) {
    return noLinks
      + "Live availability is temporarily unknown: when the lead wants to meet, ask what day and time generally work best "
      + "and tell them the agent will confirm the exact time shortly. Do not commit to a specific time and do not output SLOT_CONFIRMED.";
  }
  const lines = slots.map((s) => `${s.startISO} = ${formatSlotLabel(s.startMs, tz)}`).join("; ");
  return noLinks
    + `AVAILABLE_SLOTS (real openings on the agent's calendar, shown in ${tz}): ${lines}. `
    + "Scheduling: once the lead wants to meet (or you have the 5 data points and they are engaged), offer 2 or 3 of the "
    + "AVAILABLE_SLOTS in plain language, e.g. \"Tue, Jan 6, 9:00 AM\". Never offer, imply, or agree to any time that is "
    + "not in AVAILABLE_SLOTS; if none of them work, ask for a general preference and say the agent will confirm. "
    + "When the lead clearly says yes to ONE specific listed time, confirm it warmly in your reply and output on a new line: "
    + 'SLOT_CONFIRMED: {"start":"<the exact startISO of that slot>","end":"<the exact endISO of that slot>"}. '
    + "Output SLOT_CONFIRMED at most once, and only after an explicit yes to a specific time from the current list. "
    + "If the lead already has a booked time and now wants a different one, treat it as a reschedule: offer AVAILABLE_SLOTS and, "
    + "when they pick a new one, output SLOT_CONFIRMED for the NEW time — their earlier appointment is released automatically.";
}

// ── CONFIRMATION MARKER ──────────────────────────────────────────────────────

const MARKER_RE = /SLOT_CONFIRMED:\s*(\{[^}]*\})/;

/**
 * Extract the confirmation from raw model output.
 * Returns { startISO, endISO|null, raw } or null. `raw` is the exact matched
 * marker text — index.mjs passes it to crm_sync as the idempotency-bearing
 * payload field so retries dedupe but distinct bookings do not.
 */
export function parseSlotConfirmation(text) {
  const m = MARKER_RE.exec(String(text ?? ""));
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(m[1]); } catch { return null; }
  const startISO = isoOrNull(obj.start);
  if (!startISO) return null;
  return { startISO, endISO: isoOrNull(obj.end), raw: m[0] };
}

function isoOrNull(v) {
  if (!v) return null;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Remove every line carrying the marker so the internal contract can never
 * reach the lead. Text without the marker is returned untouched, byte for
 * byte — the existing output-filter path sees identical input.
 */
export function stripSlotConfirmation(text) {
  if (typeof text !== "string" || !text.includes(SLOT_MARKER)) return text;
  return text
    .split("\n")
    .filter((line) => !line.includes(SLOT_MARKER))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Validate a parsed confirmation before writing the APPT record.
 *  - must parse and be in the future (past times are never bookable);
 *  - when a candidate list exists, the start must be one of the offered slots
 *    (the AI is instructed to only confirm from the current list — this is the
 *    server-side enforcement of "it never invents times");
 *  - without a candidate list (degraded mode), any future time inside the
 *    horizon is accepted.
 * Returns { ok, reason, startISO, endISO }.
 */
export function validateConfirmedSlot(confirmation, { nowMs = Date.now(), slots = [] } = {}) {
  if (!confirmation?.startISO) return { ok: false, reason: "unparseable" };
  const startMs = Date.parse(confirmation.startISO);
  if (!(startMs > nowMs)) return { ok: false, reason: "in_past" };

  if (slots.length) {
    const match = slots.find((s) => s.startMs === startMs);
    if (!match) return { ok: false, reason: "not_offered" };
    return { ok: true, reason: "match", startISO: match.startISO, endISO: confirmation.endISO ?? match.endISO };
  }

  if (startMs - nowMs > MAX_HORIZON_MS) return { ok: false, reason: "beyond_horizon" };
  return {
    ok: true, reason: "no_candidates",
    startISO: new Date(startMs).toISOString(),
    endISO: confirmation.endISO ?? new Date(startMs + 30 * 60000).toISOString(),
  };
}

// ── BUSY INTERVALS ───────────────────────────────────────────────────────────

/** Existing APPT rows (KAN-32 schema: ISO `start`/`end`) → UTC-ms busy intervals. */
export function busyFromAppointments(items = []) {
  const busy = [];
  for (const it of items ?? []) {
    if (String(it?.status ?? "").toUpperCase() === "CANCELLED") continue;
    const start = Date.parse(it?.start ?? "");
    if (Number.isNaN(start)) continue;
    const endParsed = Date.parse(it?.end ?? "");
    const end = Number.isNaN(endParsed) ? start + 30 * 60000 : endParsed;
    busy.push({ start, end });
  }
  return busy.sort((a, b) => a.start - b.start);
}

/** Body for POST calendar/v3/freeBusy over one calendar. */
export function buildFreeBusyBody({ fromMs, days = 7, calendarId = "primary" } = {}) {
  return {
    timeMin: new Date(fromMs).toISOString(),
    timeMax: new Date(fromMs + days * 86_400_000).toISOString(),
    timeZone: "UTC",
    items: [{ id: calendarId }],
  };
}

/** freeBusy response → UTC-ms busy intervals across all returned calendars. */
export function parseBusyIntervals(json) {
  const busy = [];
  for (const cal of Object.values(json?.calendars ?? {})) {
    for (const b of cal?.busy ?? []) {
      const start = Date.parse(b?.start ?? ""), end = Date.parse(b?.end ?? "");
      if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) busy.push({ start, end });
    }
  }
  return busy.sort((a, b) => a.start - b.start);
}

// ── GOOGLE TOKEN (local pure mirrors of calendar/oauth/google.mjs helpers) ───

/** Expired (or about to expire) stored Google access token? Unknown expiry → not expired. */
export function isGoogleTokenExpired(creds, nowS, bufferS = 120) {
  const exp = Number(creds?.expires_at);
  return !!exp && nowS >= exp - bufferS;
}

/** Form body for a refresh_token grant (same shape calendar/oauth/google.mjs builds). */
export function buildGoogleRefreshForm({ refreshToken, clientId, clientSecret }) {
  return new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
  }).toString();
}

// ── BOOKING-LINK SUPPRESSION (AC: link is never the primary path) ────────────

const BOOKING_LINK_RE = /\b(?:https?:\/\/)?(?:[\w.-]+\.)?(?:calendly\.com|cal\.com|acuityscheduling\.com|youcanbook\.me|appointmentlink|scheduleonce\.com|hubspot\.com\/meetings)(?:\/\S*)?/gi;
const BOOKING_PHRASE_RE = /\b(?:use|click|here'?s|via|through)?\s*(?:my|the|this)\s+(?:booking|scheduling)\s+link\b[^.!?]*/gi;

export function hasBookingLink(text) {
  BOOKING_LINK_RE.lastIndex = 0; BOOKING_PHRASE_RE.lastIndex = 0;
  return BOOKING_LINK_RE.test(String(text ?? "")) || BOOKING_PHRASE_RE.test(String(text ?? ""));
}

/** Remove scheduler URLs/phrases; returns "" if nothing meaningful remains. */
export function stripBookingLinks(text) {
  BOOKING_LINK_RE.lastIndex = 0; BOOKING_PHRASE_RE.lastIndex = 0;
  return String(text ?? "")
    .replace(BOOKING_LINK_RE, "")
    .replace(BOOKING_PHRASE_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.!?,])/g, "$1")
    .trim();
}

/** Canned replacement when stripping a booking link empties the reply. */
export function buildSlotFallbackText(slots = [], tz = "America/New_York") {
  if (!slots.length) return "What day and time generally work best for you? I'll get it confirmed right away.";
  const opts = slots.slice(0, 2).map((s) => formatSlotLabel(s.startMs, tz));
  return `Would ${opts.join(" or ")} work for you?`;
}

// ── KAN-18 (AC2/AC4): Google Calendar events endpoints (pure URL builders) ───
export function buildGoogleEventsUrl(calendarId = "primary") {
  return `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
}
export function buildGoogleEventUrl(calendarId = "primary", eventId) {
  return `${buildGoogleEventsUrl(calendarId)}/${encodeURIComponent(eventId)}`;
}

// ── KAN-18 (AC1): the slot the lead tried to confirm was taken by another lead
// between the offer and the confirmation — apologize and re-offer, never confirm.
export function buildSlotTakenText(slots = [], tz = "America/New_York") {
  if (!slots.length) return "Ah, that time was just taken. What other day/time generally works and I'll lock it in?";
  const opts = slots.slice(0, 2).map((s) => formatSlotLabel(s.startMs, tz));
  return `Sorry — that time was just taken. Would ${opts.join(" or ")} work instead?`;
}

/**
 * KAN-18 AC1 (extended): the model's "you're all set" text may only go out when
 * the slot it confirmed was actually written. Any other outcome — slot taken,
 * confirmation rejected (not offered / in the past / beyond horizon), write
 * error — must be replaced with the apology + fresh options. "duplicate" is an
 * SQS-retry replay of an already-booked slot, so the confirmation stands.
 * Blocked output (filteredOk=false) is handled by the BLOCK path, not here.
 */
export function shouldReplaceConfirmationText({ confirmation, filteredOk, outcome }) {
  if (!confirmation || !filteredOk) return false;
  return outcome !== "booked" && outcome !== "duplicate";
}
