/**
 * Pure missed-call decision + record shapes (KAN-60/KAN-61) — node builtins
 * only (imports only the sibling pure comms.mjs), unit-testable.
 *
 *   - textBackDecision: suppression + TCPA quiet-hours gate. Quiet-hours calls
 *     defer to the existing SYS#OUTBOX (flushed ~08:05 local by outbox_flush),
 *     never an immediate send. Opted-out callers get NOTHING.
 *   - outboxItem: byte-compatible with the item ai/index.mjs sendOrDefer writes
 *     and conversation/outbox_flush consumes (PK "SYS#OUTBOX",
 *     SK `${dueISO}#${teamId}#${phone}#${createdMs}`).
 *   - callEventDedupItem: CallSid idempotency marker — Twilio webhook retries
 *     and voice-request/status-callback double-fire must not double-text.
 *   - missedCallLeadItem: the same canonical LEAD row ingest writes (D-3
 *     deterministic lead_id) so the caller's reply joins the standard
 *     qualification loop (routing / escalation / dashboard all read this shape).
 *   - conversationTurnItem: the same TEAM#<id>#CONV turn the AI lambda persists,
 *     so the reply path sees a prior assistant turn (no duplicate first-contact
 *     disclosure) and Claude gets the text-back as context.
 */
import { isQuietHours, nextFlushAtISO } from "./comms.mjs";

export const MISSED_CALL_SOURCE = "missed_call";
/** KAN-59/61 compliance note: a missed inbound call is an inbound inquiry. */
export const CONSENT_BASIS_INBOUND_CALL = "inbound_call";

/**
 * → { action: "suppress" } | { action: "suppress", reason: "paused" }
 *   | { action: "defer", dueISO } | { action: "send" }
 * Suppression wins over everything; quiet hours defer; otherwise send now.
 * `paused` (T2): a human agent has taken this lead over in Follow Up Boss
 * (TEAM#<id>#PAUSE row) — the agent owns the thread, no automated text-back.
 */
export function textBackDecision({ phone, optedOut = false, paused = false, nowMs = Date.now() } = {}) {
  if (optedOut) return { action: "suppress" };
  if (paused === true) return { action: "suppress", reason: "paused" };
  if (isQuietHours(phone, nowMs)) return { action: "defer", dueISO: nextFlushAtISO(phone, nowMs) };
  return { action: "send" };
}

/** Quiet-hours deferral — MUST match the ai/outbox_flush SYS#OUTBOX contract. */
export function outboxItem({ teamId, phone, body, twilioNumber, nowMs = Date.now() }) {
  const dueISO = nextFlushAtISO(phone, nowMs);
  return {
    PK: "SYS#OUTBOX",
    SK: `${dueISO}#${teamId}#${phone}#${nowMs}`,
    team_id: teamId,
    phone,
    body,
    twilio_number: twilioNumber,
    due_at: dueISO,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + 604_800, // 7-day safety TTL (same as ai)
  };
}

/** CallSid idempotency marker (24-h TTL — far beyond Twilio's retry window). */
export function callEventDedupItem({ callSid, teamId, nowMs = Date.now() }) {
  return {
    PK: `MISSEDCALL#${callSid}`,
    SK: "EVENT",
    team_id: teamId,
    created_at: nowMs,
    expires_at: Math.floor(nowMs / 1000) + 86_400,
  };
}

/** Canonical LEAD row — same shape ingest writes for a new lead (D-3 keys). */
export function missedCallLeadItem({ teamId, phone, nowMs = Date.now() }) {
  const nowIso = new Date(nowMs).toISOString();
  const leadId = `LEAD#${phone}`;
  return {
    PK: `TEAM#${teamId}#LEAD`,
    SK: leadId,
    lead_id: leadId,
    team_id: teamId,
    phone,
    name: null,
    email: null,
    source: MISSED_CALL_SOURCE,
    property_address: null,
    price: null,
    routing_status: "PENDING",
    created_at: nowIso,
    updated_at: nowIso,
    gsi1pk: `TEAM#${teamId}#LEAD`,
    gsi1sk: nowIso,
    expires_at: Math.floor(nowMs / 1000) + 15_552_000, // 180-day hot window (KAN-69)
  };
}

/** Conversation turn — same shape the AI lambda persists on TEAM#<id>#CONV. */
export function conversationTurnItem({ teamId, phone, content, role = "assistant", nowMs = Date.now(), twilioSid = null }) {
  return {
    PK: `TEAM#${teamId}#CONV`,
    SK: `${phone}#${nowMs}`,
    role,
    content,
    channel: "sms",
    expires_at: Math.floor(nowMs / 1000) + 15_552_000, // 180d, ages out with the lead (KAN-69)
    ...(twilioSid ? { twilio_sid: twilioSid } : {}),   // real send → delivery-status webhook marks this row
  };
}
