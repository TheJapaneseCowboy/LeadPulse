/**
 * Lead detail (pure, unit-tested) — GET /v1/leads/{leadId}.
 *
 * The broker's supervision view of one lead: the LEAD row, the SMS transcript
 * (TEAM#<id>#CONV, SK `${phone}#${epochMs}`, written by ai/index.mjs), the
 * appointment(s) (TEAM#<id>#APPT, SK `${leadId}#${startISO}`, ai/appointment.mjs),
 * the human-takeover pause (TEAM#<id>#PAUSE / <phone>, fub_lead_worker) and
 * the assigned agent's name. Agents keep reading the lead in Follow Up Boss;
 * this is what FUB cannot show: AI state, routing, claim, appointment.
 */
const PHONE_RE = /^\+?[\d][\d\s().-]{6,20}$/;

/** `LEAD#<phone>` or a bare phone → phone, or null when it is not a phone-shaped key. */
export function parseLeadId(raw) {
  const phone = String(raw ?? "").replace(/^LEAD#/, "").trim();
  return PHONE_RE.test(phone) ? phone : null;
}

export function leadDetailKeys(teamId, phone) {
  const leadId = `LEAD#${phone}`;
  return {
    lead:  { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
    pause: { PK: `TEAM#${teamId}#PAUSE`, SK: phone },
    conv:  { pk: `TEAM#${teamId}#CONV`, skPrefix: `${phone}#` },
    appt:  { pk: `TEAM#${teamId}#APPT`, skPrefix: `${leadId}#` },
  };
}

/** Only these lead attributes leave the Lambda (no keys, GSI attrs, raw payloads). */
export const LEAD_PUBLIC_FIELDS = Object.freeze([
  "lead_id", "phone", "name", "email", "source", "property_address", "price",
  "routing_status", "assigned_agent", "routing_dispatched_at", "claimed_at", "call_logged_at",
  "ai_paused", "ai_paused_reason", "ai_resumed_at", "fub_person_id", "created_at", "updated_at",
  "qualification", "is_hot", "qualified_at", // written by routing on QUALIFICATION_COMPLETE (routing/handoff.mjs)
]);

export function publicLead(item) {
  const out = {};
  for (const k of LEAD_PUBLIC_FIELDS) if (item[k] !== undefined) out[k] = item[k];
  return out;
}

/** Follow Up Boss person page. Account-agnostic host; FUB redirects to the logged-in account. */
export function fubPersonUrl(personId) {
  const id = String(personId ?? "").trim();
  return /^\d+$/.test(id) ? `https://app.followupboss.com/2/people/view/${id}` : null;
}

/** CONV items → ordered transcript. Timestamp comes from the sort key, not a payload field. */
export function transcriptFrom(convItems = [], phone) {
  const prefixLen = String(phone).length + 1;
  const turns = [];
  for (const it of convItems) {
    if (!it || typeof it.SK !== "string") continue;
    const ms = Number(it.SK.slice(prefixLen));
    if (!Number.isFinite(ms)) continue;
    const role = it.role === "user" ? "lead" : it.role === "assistant" ? "ai" : String(it.role ?? "system");
    turns.push({ role, body: String(it.content ?? ""), at: new Date(ms).toISOString(), channel: it.channel ?? "sms" });
  }
  turns.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return turns;
}

export function publicAppointment(item) {
  if (!item) return null;
  return {
    start: item.start ?? null, end: item.end ?? null, status: item.status ?? null,
    agent_id: item.agent_id ?? null, agent_name: item.agent_name ?? null,
    property_address: item.property_address ?? null, source: item.source ?? null,
    gcal_event_id: item.gcal_event_id ?? null, created_at: item.created_at ?? null,
  };
}

/** The response body. `agent` is the AGENT# row of lead.assigned_agent when it exists. */
export function buildLeadDetail({ lead, convItems = [], apptItems = [], pause = null, agent = null } = {}) {
  if (!lead) return null;
  const appts = apptItems.map(publicAppointment).filter(Boolean)
    .sort((a, b) => String(b.start).localeCompare(String(a.start)));
  return {
    lead: publicLead(lead),
    turns: transcriptFrom(convItems, lead.phone),
    appointment: appts[0] ?? null,
    appointments: appts,
    paused: pause ? { since: pause.paused_at ?? pause.created_at ?? null, reason: pause.reason ?? lead.ai_paused_reason ?? null, by: pause.agent_name || pause.fub_user_id || null } : null,
    agent: agent ? { agent_id: agent.agent_id ?? null, name: agent.name ?? null, phone_number: agent.phone_number ?? null } : null,
    fub_url: fubPersonUrl(lead.fub_person_id),
  };
}
