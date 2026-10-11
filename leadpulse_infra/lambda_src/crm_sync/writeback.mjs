/**
 * Pure CRM write-back helpers (KAN-20) — node builtins only (node:crypto),
 * so they are unit-testable in CI without an npm install AND get bundled
 * into the crm_sync zip alongside index.mjs (pattern: ./fub.mjs,
 * ingest/security.mjs, stripe_webhook/verify.mjs).
 *
 * Owns every formatting / payload-shaping decision of the write-back:
 *   - qualification parsing + summary note (moved verbatim from index.mjs)
 *   - full-transcript rendering with a hard size cap
 *   - defensive appointment normalization (APPT records don't exist yet —
 *     booking hasn't shipped — so accept several plausible field spellings)
 *   - FUB /v1/events and /v1/appointments request bodies
 *   - person-id extraction from the /v1/events response
 *   - deterministic idempotency key derivation
 *   - transient-vs-permanent error classification for safe retries
 *
 * The AWS SDK and fetch calls stay in index.mjs.
 */
import { createHash } from "node:crypto";

// ── QUALIFICATION PARSING (moved from index.mjs — behavior unchanged) ────────

/**
 * Normalizes loose model outputs into a strict, clean boolean string ("Yes" or "No").
 * Protects the codebase from the classic JavaScript truthy string-coercion trap
 * where an LLM returns the string literal "false" but it evaluates to true.
 */
export function normalizeBooleanIndicator(value) {
  if (value === true || String(value).trim().toLowerCase() === "true") {
    return "Yes";
  }
  return "No";
}

/**
 * "unknown" is what the model writes for a field it never got to — the
 * explicit-request handoff fires before all 5 data points are gathered. For
 * any yes/no decision (pre-approval, hotness) an unknown is a missing value.
 */
export function isUnknown(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "unknown";
}

/**
 * Extracts and deserializes structured qualification parameters from the raw AI signal string.
 * Expects the signal pattern: "QUALIFICATION_COMPLETE: { JSON_PAYLOAD }"
 * Accepts both payload shapes: the 5-point one and the explicit-request one
 * (every unknown field literally "unknown", plus an optional `next_step`).
 * Lambdas bundle only their own dir, so routing/handoff.mjs carries a
 * byte-identical copy; tests/handoff.test.mjs asserts they never drift.
 */
export function parseQualification(qualString) {
  if (!qualString) return null;

  const match = qualString.match(/QUALIFICATION_COMPLETE:\s*(\{.*\})/s);
  if (!match) return null;

  try {
    return JSON.parse(match[1]);
  } catch (parseError) {
    console.log(JSON.stringify({
      level: "WARN",
      event: "CRM_QUAL_JSON_PARSE_FAILED",
      error: parseError.message,
      ts: Date.now(),
    }));
    return null;
  }
}

/**
 * Compiles a clean, human-readable workspace dispatch note for the CRM agent.
 * Uses strict normalizers to guarantee input stream data formatting.
 */
export function formatConversationNote(qual, lead) {
  const q = parseQualification(qual);

  const headerSection = [
    `📱 LeadPulse AI Qualification Summary`,
    `Lead: ${lead?.name ?? "Unknown"} | ${lead?.phone ?? ""}`,
    `Source: ${lead?.source ?? "unknown"} | Property: ${lead?.property_address ?? "N/A"}`,
    ``,
  ];

  if (!q) {
    return [...headerSection, "Qualification data not available."].join("\n");
  }

  // "unknown" prints as the literal "unknown" (never "No" / undefined); the
  // Next step line appears only when the payload carries one.
  const yesNo = (v) => (isUnknown(v) ? "unknown" : normalizeBooleanIndicator(v));
  const nextStep = typeof q.next_step === "string" ? q.next_step.trim() : "";
  const parameterMetrics = [
    `⏱ Timeline:          ${q.timeline ?? "not provided"}`,
    `💰 Price range:      ${q.price_range ?? "not provided"}`,
    `✅ Pre-approved:     ${yesNo(q.pre_approved)}`,
    `🏠 Living situation: ${q.living_situation ?? "not provided"}`,
    `🎯 Motivation:       ${q.motivation ?? "not provided"}`,
    `🔥 Hot lead:         ${yesNo(q.is_hot)}`,
    ...(nextStep ? [`➡️ Next step:        ${nextStep}`] : []),
  ];

  return [...headerSection, ...parameterMetrics].join("\n");
}

// ── TRANSCRIPT ───────────────────────────────────────────────────────────────

const ROLE_LABELS = { user: "Lead", assistant: "AI" };

/** Default hard cap keeps the FUB note comfortably under body-size limits. */
export const TRANSCRIPT_MAX_CHARS = 30_000;

/**
 * Render conversation turns ([{ role, content }] — the exact shape the AI
 * lambda holds in memory and persists to TEAM#<id>#CONV) as readable lines.
 * Malformed entries are skipped; order is preserved. When the rendered text
 * would exceed `maxChars`, older turns are dropped first (the newest turns
 * are the qualification — the part the agent needs) and a truncation marker
 * is prepended. Returns "" when there is nothing to render.
 */
export function formatTranscript(turns, { maxChars = TRANSCRIPT_MAX_CHARS } = {}) {
  if (!Array.isArray(turns) || turns.length === 0) return "";

  const lines = [];
  for (const t of turns) {
    const content = typeof t?.content === "string" ? t.content.trim() : "";
    if (!content) continue;
    const label = ROLE_LABELS[t.role] ?? String(t.role ?? "Unknown");
    lines.push(`${label}: ${content}`);
  }
  if (lines.length === 0) return "";

  let text = lines.join("\n");
  if (text.length <= maxChars) return text;

  // Keep the newest turns; drop from the top until we fit.
  const marker = "[… transcript truncated — earliest messages omitted …]";
  while (lines.length > 1 && text.length > maxChars - marker.length - 1) {
    lines.shift();
    text = lines.join("\n");
  }
  return `${marker}\n${text}`.slice(-(maxChars));
}

// ── APPOINTMENT (defensive — booking has not shipped yet) ────────────────────

function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const d = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Normalize whatever appointment shape upstream eventually produces into
 * { start, end, title, description, location } (ISO 8601 strings) or null.
 * APPT records do not exist in the codebase yet, so accept the plausible
 * field spellings a DynamoDB APPT item or invoke payload might carry.
 * A parseable start time is mandatory — without it there is nothing to book.
 */
export function normalizeAppointment(appt) {
  if (!appt || typeof appt !== "object") return null;

  const start = toIso(appt.start ?? appt.start_time ?? appt.starts_at ?? appt.startTime);
  if (!start) return null;

  return {
    start,
    end:         toIso(appt.end ?? appt.end_time ?? appt.ends_at ?? appt.endTime),
    title:       appt.title ?? appt.subject ?? "Appointment booked by LeadPulse AI",
    description: appt.description ?? appt.notes ?? appt.note ?? "",
    location:    appt.location ?? appt.address ?? appt.property_address ?? "",
  };
}

// ── NOTE + FUB REQUEST BODIES ────────────────────────────────────────────────

/**
 * Full write-back note: qualification summary (identical to the legacy note),
 * then the appointment (when one exists), then the full transcript.
 */
export function buildWritebackNote({ qualification, lead, transcript, appointment } = {}) {
  const sections = [formatConversationNote(qualification, lead)];

  const appt = normalizeAppointment(appointment);
  if (appt) {
    sections.push([
      `📅 Appointment`,
      `Start: ${appt.start}`,
      appt.end ? `End:   ${appt.end}` : null,
      appt.location ? `Where: ${appt.location}` : null,
    ].filter(Boolean).join("\n"));
  }

  const transcriptText = formatTranscript(transcript);
  if (transcriptText) {
    sections.push(`— Full conversation transcript —\n${transcriptText}`);
  }

  return sections.join("\n\n");
}

/**
 * Body for POST /v1/events — creates/dedupes the contact and attaches the note
 * in one call. Shape is byte-for-byte what index.mjs historically sent.
 */
export function buildFubEventBody({ lead = {}, qualification, note } = {}) {
  const qObj = parseQualification(qualification);

  const nameParts = (lead.name ?? "").split(" ");
  const person = {
    firstName: nameParts[0] ?? "",
    lastName:  nameParts.slice(1).join(" ") ?? "",
    phones:    lead.phone ? [{ value: lead.phone, type: "mobile" }] : [],
    emails:    lead.email ? [{ value: lead.email, type: "personal" }] : [],
  };

  return {
    source:   `LeadPulse (${lead.source ?? "website"})`,
    type:     "Property Inquiry",
    person,
    note,
    tags:     ["LeadPulse AI", lead.source ?? "unknown", !isUnknown(qObj?.is_hot) && qObj?.is_hot ? "hot" : "nurture"],
    property: lead.property_address ? { address: lead.property_address } : undefined,
  };
}

/**
 * Body for POST /v1/appointments. `appointment` must already be normalized
 * (see normalizeAppointment). Undefined-valued keys are stripped so we never
 * send explicit nulls to FUB.
 */
export function buildFubAppointmentBody({ appointment, lead = {}, personId } = {}) {
  const body = {
    title:       appointment.title,
    description: appointment.description || `Booked by LeadPulse AI for ${lead.name ?? lead.phone ?? "lead"}`,
    start:       appointment.start,
    end:         appointment.end ?? undefined,
    location:    appointment.location || undefined,
    invitees:    [{ personId }],
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

/**
 * Pull the FUB person id out of a POST /v1/events response body. FUB has
 * historically answered with the (created or deduped) person object, but be
 * liberal in what we accept. Returns a positive integer or null.
 */
export function extractFubPersonId(json) {
  const candidate = json?.person?.id ?? json?.personId ?? json?.id;
  const n = Number(candidate);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ── IDEMPOTENCY + RETRY CLASSIFICATION ───────────────────────────────────────

/**
 * Deterministic idempotency key for one qualification event of one lead of one
 * tenant. Lambda async retries re-deliver the *identical* payload, so hashing
 * (teamId, phone, qualification signal) yields the same key on every retry —
 * and a different key if the lead ever re-qualifies with new answers.
 * The parsed qualification JSON is key-sorted first so cosmetic key-order
 * differences don't defeat idempotency.
 */
export function deriveIdempotencyKey({ teamId, phone, qualification } = {}) {
  const q = parseQualification(qualification);
  const qualPart = q
    ? JSON.stringify(Object.keys(q).sort().map((k) => [k, q[k]]))
    : String(qualification ?? "");
  return createHash("sha256")
    .update(`${teamId ?? ""}|${phone ?? ""}|${qualPart}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Should this sync failure be retried? Transient: network-level failures
 * (no HTTP status at all), timeouts, throttles, and server errors.
 * Permanent: every other 4xx — bad payloads and revoked credentials do not
 * heal by retrying. (401 on OAuth is already handled by the in-flight
 * refresh-and-retry inside the adapter, so a surviving 401 is permanent.)
 */
export function isRetryableSyncError(err) {
  const status = Number(err?.status);
  if (!Number.isFinite(status) || status === 0) return true; // network / DNS / reset
  if (status === 408 || status === 425 || status === 429) return true;
  return status >= 500;
}
