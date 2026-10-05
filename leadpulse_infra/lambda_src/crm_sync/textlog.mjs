/**
 * Pure helpers for mirroring AI SMS turns into the lead's Follow Up Boss
 * timeline via POST /v1/textMessages (log-only: FUB cannot send through it).
 * Node builtins only — tested in tests/fub_takeover.test.mjs.
 *
 * The ai Lambda invokes crm_sync async with { teamId, lead, lead_id, text_log:
 * [{ direction: "in"|"out", body, at(ms) }] }. Each entry has its own
 * idempotency marker under TEAM#<id>#CRMSYNC so async retries never post a
 * text twice.
 */
export const FUB_TEXT_MESSAGES_URL = "https://api.followupboss.com/v1/textMessages";
export const TEXT_MAX_CHARS = 1600;

export function selectTextLogEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) =>
    e && (e.direction === "in" || e.direction === "out") &&
    typeof e.body === "string" && e.body.trim().length > 0 &&
    Number.isFinite(Number(e.at)));
}

export function textLogKey(phone, entry) {
  return `TEXT#${phone}#${entry.direction}#${Number(entry.at)}`;
}

export function textLogMarkerItem(teamId, phone, entry, nowMs = Date.now()) {
  return {
    PK: `TEAM#${teamId}#CRMSYNC`,
    SK: `KEY#${textLogKey(phone, entry)}`,
    status: "synced",
    kind: "text_log",
    ts: nowMs,
    expires_at: Math.floor(nowMs / 1000) + 15_552_000, // 180d
  };
}

/** Body for POST /v1/textMessages. Inbound = lead → team number. */
export function buildFubTextMessageBody(entry, { personId, teamNumber, leadPhone }) {
  const isIncoming = entry.direction === "in";
  const pid = Number(personId);
  return {
    personId:   Number.isFinite(pid) && pid > 0 ? pid : String(personId),
    message:    String(entry.body).slice(0, TEXT_MAX_CHARS),
    isIncoming,
    toNumber:   isIncoming ? teamNumber : leadPhone,
    fromNumber: isIncoming ? leadPhone : teamNumber,
    created:    new Date(Number(entry.at)).toISOString(),
  };
}
