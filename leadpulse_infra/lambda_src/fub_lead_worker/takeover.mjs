/**
 * Pure helpers for the FUB takeover / sync events (peopleUpdated,
 * textMessagesCreated) — node builtins only, unit-tested in CI
 * (tests/fub_takeover.test.mjs), bundled with the worker's index.mjs.
 *
 * Takeover pause: FUB stopped exposing text content over its API in May 2025,
 * so the signal is metadata only — "a human FUB user sent a text to this
 * lead". That writes TEAM#<teamId>#PAUSE / <phone>; the ai Lambda checks it
 * right after the opt-out record and sends nothing while it exists. Our own
 * logged texts (crm_sync POST /v1/textMessages) carry the tenant's Twilio
 * number, which is how they are told apart from an agent's.
 */

export const WEBHOOK_EVENTS = ["peopleCreated", "peopleUpdated", "textMessagesCreated"];
export const FUB_TEXT_MESSAGES_URL = "https://api.followupboss.com/v1/textMessages";
export const FUB_PEOPLE_URL = "https://api.followupboss.com/v1/people";
/** FUB stages (case-insensitive) that end AI outreach for the lead. */
export const CLOSED_STAGES = ["closed", "trash"];
export const PAUSE_REASONS = { HUMAN_TEXT: "human_text", STAGE_CLOSED: "stage_closed", MANUAL: "manual" };

export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

export const fubTextMessageUrl = (id) => `${FUB_TEXT_MESSAGES_URL}/${encodeURIComponent(id)}`;
export const fubPersonUrl      = (id) => `${FUB_PEOPLE_URL}/${encodeURIComponent(id)}`;

export function isClosedStage(stage) {
  return CLOSED_STAGES.includes(String(stage ?? "").trim().toLowerCase());
}

/**
 * Classify one FUB textMessage record against the tenant.
 * Returns { kind: "human_outbound" | "ours" | "lead_inbound" | "ignore", phone, ... }.
 * "human_outbound" is the takeover signal.
 */
export function classifyFubText(tm, team) {
  if (!tm || tm.id == null) return { kind: "ignore", reason: "malformed" };
  const ours = toE164(team?.twilio_number);
  const from = toE164(tm.fromNumber);
  const to   = toE164(tm.toNumber);
  const incoming = tm.isIncoming === true || tm.isIncoming === 1 || tm.isIncoming === "1";
  if (ours && (from === ours || to === ours)) return { kind: "ours", phone: incoming ? from : to };
  if (incoming) return { kind: "lead_inbound", phone: from };
  if (!to) return { kind: "ignore", reason: "no_to_number" };
  return {
    kind: "human_outbound",
    phone: to,
    fubUserId: tm.userId != null ? String(tm.userId) : "",
    personId:  tm.personId != null ? String(tm.personId) : "",
  };
}

export function pauseKey(teamId, phone) {
  return { PK: `TEAM#${teamId}#PAUSE`, SK: phone };
}

export function pauseItem(teamId, phone, { reason, fubUserId = "", fubTextId = "", personId = "", nowMs = Date.now() } = {}) {
  if (!teamId || !phone || !reason) throw new Error("teamId, phone, reason required");
  return {
    ...pauseKey(teamId, phone),
    paused_at: new Date(nowMs).toISOString(),
    reason,
    fub_user_id: fubUserId,
    fub_text_id: fubTextId,
    fub_person_id: personId,
    expires_at: Math.floor(nowMs / 1000) + 15_552_000, // 180d, ages out with the lead
  };
}

/** Flag the LEAD row (never upserts a phantom lead). */
export function leadPauseParams(tableName, teamId, phone, { reason, nowIso = new Date().toISOString() } = {}) {
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${phone}` },
    UpdateExpression: "SET ai_paused = :t, ai_paused_at = :n, ai_paused_reason = :r, updated_at = :n",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":t": true, ":n": nowIso, ":r": reason },
  };
}

/** Dashboard resume: clear the flag on the LEAD row. */
export function leadResumeParams(tableName, teamId, phone, nowIso = new Date().toISOString()) {
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${phone}` },
    UpdateExpression: "SET ai_paused = :f, ai_resumed_at = :n, updated_at = :n REMOVE ai_paused_reason",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":f": false, ":n": nowIso },
  };
}

/** What a peopleUpdated payload tells us. */
export function assignmentFromPerson(person) {
  const uid = person?.assignedUserId;
  return {
    fubUserId: uid != null && uid !== "" ? String(uid) : "",
    stage:     String(person?.stage ?? "").trim(),
  };
}

/** Mirror FUB's assignment + stage onto the LEAD row (roster key = fub-<userId>). */
export function leadAssignmentParams(tableName, teamId, phone, { fubUserId, stage, nowIso = new Date().toISOString() } = {}) {
  const sets = ["updated_at = :n", "fub_stage = :s"];
  const values = { ":n": nowIso, ":s": stage ?? "" };
  if (fubUserId) {
    sets.push("assigned_fub_user_id = :u", "assigned_agent_id = :a");
    values[":u"] = fubUserId; values[":a"] = `fub-${fubUserId}`;
  }
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}#LEAD`, SK: `LEAD#${phone}` },
    UpdateExpression: "SET " + sets.join(", "),
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: values,
  };
}
