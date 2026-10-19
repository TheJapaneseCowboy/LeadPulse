/**
 * Pure agent-handoff decision helpers (KAN-19) — node builtins only, so they
 * are unit-testable in CI without npm install AND bundled into the routing zip
 * (pattern: lpp.mjs, ingest/security.mjs). Tested in tests/handoff.test.mjs.
 *
 * KAN-19 defect: a SOLO tenant has no TEAM#<id> / AGENT#<sub> roster rows
 * (provisioning seeds only TEAM METADATA), so the old inline logic built an
 * empty eligible pool, logged ALL_AGENTS_RED_ZONE and "blasted" zero agents —
 * qualified leads were never dispatched. The fix: when the roster is EMPTY,
 * the broker on TEAM METADATA (broker_name / broker_phone, written by
 * POST /v1/onboarding/complete) is the implicit sole ACTIVE routing target.
 *
 * Mode precedence (multi-agent behavior preserved exactly):
 *   1. roster has eligible agents           → ROUND_ROBIN   (unchanged)
 *   2. roster non-empty, all in Red Zone    → RED_ZONE_BLAST (unchanged)
 *   3. roster EMPTY, broker contact on META → SOLO_BROKER   (KAN-19, new)
 *   4. roster EMPTY, no broker contact      → UNROUTABLE    (KAN-19, fail loud)
 */

// Marker agent_id for the implicit solo-broker target. Signed into the claim
// JWT and threaded through the escalation queue message. Escalation keeps its
// own copy (each Lambda zip contains only its own dir — lambda.tf archive_file);
// tests/escalation_solo.test.mjs asserts the two constants stay in sync.
export const SOLO_BROKER_AGENT_ID = "SOLO_BROKER";

/** The exact eligibility predicate the roster path has always used. */
export function eligibleAgents(agents) {
  return (Array.isArray(agents) ? agents : []).filter(a =>
    a.status === "ACTIVE" && (a.lpp_score ?? 5.0) >= 4.0
  );
}

// Best-effort E.164 (US default) — Twilio requires it. Same algorithm the
// onboarding Lambda uses for the welcome SMS; METADATA.broker_phone is stored
// as raw trimmed user input, so normalize before dialing.
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

/**
 * KAN-19: synthesize the implicit sole agent from TEAM METADATA broker fields.
 * Returns null when there is no usable broker phone (caller fails loudly).
 * Shaped like a roster AGENT# item so the dispatch path treats it uniformly.
 */
export function brokerAsImplicitAgent(teamMeta) {
  const phone = toE164(teamMeta?.broker_phone);
  if (!phone) return null;
  return {
    SK:           `AGENT#${SOLO_BROKER_AGENT_ID}`,
    agent_id:     SOLO_BROKER_AGENT_ID,
    name:         teamMeta.broker_name ?? "Broker",
    phone_number: phone,
    status:       "ACTIVE",
    lpp_score:    5.0,
    implicit:     true,
  };
}

/**
 * The handoff decision. Inputs are plain data (roster items, METADATA item,
 * raw round-robin pointer); no I/O.
 *
 * Returns one of:
 *   { mode: "PINNED", selected }                      (FUB-assigned agent, in rotation)
 *   { mode: "ROUND_ROBIN", selected, pointer, newPointer }
 *   { mode: "RED_ZONE_BLAST" }
 *   { mode: "SOLO_BROKER", selected }
 *   { mode: "UNROUTABLE", reason }
 */
export function selectHandoff({ agents, teamMeta, pointer, pinnedAgentId = null }) {
  const roster   = Array.isArray(agents) ? agents : [];
  const eligible = eligibleAgents(roster);

  // FUB assignment mirror (fub_lead_worker/takeover.mjs writes LEAD.assigned_agent_id
  // = fub-<userId> on peopleUpdated): when the assigned agent is in rotation and
  // reachable, the handoff goes to them, bypassing round-robin. An assigned
  // agent who is paused or has no phone falls through to the normal paths.
  if (pinnedAgentId) {
    const pinned = eligible.find(a => a.SK === `AGENT#${pinnedAgentId}` && a.phone_number);
    if (pinned) return { mode: "PINNED", selected: pinned };
  }

  // Identical pointer math to the historical inline code.
  const p = (pointer ?? 0) % Math.max(eligible.length, 1);

  if (eligible.length > 0) {
    return {
      mode:       "ROUND_ROBIN",
      selected:   eligible[p],
      pointer:    p,
      newPointer: (p + 1) % eligible.length,
    };
  }

  if (roster.length > 0) {
    // Multi-agent team with every agent in the Red Zone — preserved exactly
    // (emergency blast to the whole roster; never falls through to the broker).
    return { mode: "RED_ZONE_BLAST" };
  }

  // Empty roster — solo tenant. The broker IS the routing target (KAN-19).
  const broker = brokerAsImplicitAgent(teamMeta);
  if (broker) return { mode: "SOLO_BROKER", selected: broker };

  return { mode: "UNROUTABLE", reason: "EMPTY_ROSTER_NO_BROKER_CONTACT" };
}

// The one-tap claim page (code/dashboard/claim.html) is synced to the app bucket
// under the /dashboard/ prefix (tooling_test_scripts/deploy_frontend.sh), so the
// SMS link must carry the full static path. Escalation keeps its own copy of
// this helper (escalation/solo.mjs — each zip holds only its own dir);
// tests/escalation_solo.test.mjs asserts the two stay byte-identical.
export const CLAIM_PAGE_PATH = "/dashboard/claim.html";

/**
 * Claim/steal URL builder. The base follows the environment: APP_BASE_URL is
 * set in the Lambda env for non-prod only (lambda.tf), so prod defaults to
 * the prod host — product code is identical in every environment.
 */
export function claimUrlFor(token, { steal = false, baseUrl = process.env.APP_BASE_URL ?? "https://app.appointmentturn.com" } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return `${base}${CLAIM_PAGE_PATH}?token=${encodeURIComponent(token)}${steal ? "&steal=1" : ""}`;
}

// ── Qualification payload (explicit-request handoff) ────────────────────────
// Byte-identical copy of crm_sync/writeback.mjs parseQualification — each
// Lambda zip contains only its own dir. tests/handoff.test.mjs asserts the
// two function sources stay in sync.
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

/** The lead's requested next step out of the raw AI turn, or null. Pure. */
export function nextStepFrom(aiText) {
  const q = typeof aiText === "string" ? parseQualification(aiText) : null;
  return typeof q?.next_step === "string" ? q.next_step : null;
}

/** Hard cap on the next-step sentence in the claim SMS (no runaway model text). */
export const CLAIM_SMS_NEXT_STEP_MAX = 120;

// One clean sentence or nothing: non-strings, blanks and the literal
// "unknown" yield null; whitespace/newlines collapse; trailing periods go
// (the builder adds its own); over-long text is cut at the cap with an ellipsis.
function normalizeNextStep(nextStep) {
  if (typeof nextStep !== "string") return null;
  let s = nextStep.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  if (!s || s.toLowerCase() === "unknown") return null;
  if (s.length > CLAIM_SMS_NEXT_STEP_MAX) s = s.slice(0, CLAIM_SMS_NEXT_STEP_MAX - 1).trimEnd() + "…";
  return s;
}

/**
 * Claim-notification SMS body (AC 3: lead details + takeover/claim path).
 * Byte-identical to the historical inline body for roster agents; the solo
 * broker gets the same contract. When the lead explicitly asked for
 * something (`nextStep`, from the QUALIFICATION_COMPLETE payload), one
 * "Asked for: …" sentence sits between the property and the claim link;
 * without one the body is unchanged byte for byte.
 */
export function buildClaimSms(lead, claimUrl, { nextStep } = {}) {
  const leadName = lead?.name ?? "New lead";
  const property = lead?.property_address ?? "a property";
  const step = normalizeNextStep(nextStep);
  return [
    `🔔 Hot lead: ${leadName} is interested in ${property}.`,
    ...(step ? [`Asked for: ${step}.`] : []),
    `Tap to claim (3 min window): ${claimUrl}`,
  ].join(" ");
}

// ── Dispatch guard (launch hardening) ───────────────────────────────────────
// The ai lambda invokes routing on EVERY turn whose raw model output contains
// QUALIFICATION_COMPLETE — a chatty lead re-paged the agent and re-armed the
// 3-minute escalation on each turn, and an already-CLAIMED lead was dispatched
// again. This conditional update claims the right to dispatch exactly once per
// lead: it succeeds only when the LEAD row exists, is still PENDING (or has no
// status yet) and has never been dispatched. It never creates a row
// (attribute_exists(PK)), so a reply from an unknown number cannot mint a lead.
// The state machine is untouched: routing_status stays PENDING → CLAIMED; the
// marker is a separate attribute so the dashboard claim condition and the
// escalation PENDING check keep working unchanged.
export const DISPATCH_GUARD_CONDITION =
  "attribute_exists(PK) AND attribute_not_exists(routing_dispatched_at) AND (attribute_not_exists(routing_status) OR routing_status = :pending)";

export function dispatchGuardParams({ tableName, teamId, leadId, nowMs = Date.now() }) {
  if (!tableName || !teamId || !leadId) throw new Error("tableName, teamId, leadId required");
  return {
    TableName:                 tableName,
    Key:                       { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
    UpdateExpression:          "SET routing_dispatched_at = :now",
    ConditionExpression:       DISPATCH_GUARD_CONDITION,
    ExpressionAttributeValues: { ":now": nowMs, ":pending": "PENDING" },
  };
}

/** Undo the guard when dispatch itself failed, so Lambda's async retry can re-dispatch. */
export function dispatchGuardReleaseParams({ tableName, teamId, leadId }) {
  return {
    TableName:           tableName,
    Key:                 { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
    UpdateExpression:    "REMOVE routing_dispatched_at",
    ConditionExpression: "attribute_exists(PK)",
  };
}

// ── Round-robin pointer: compare-and-set (launch hardening) ─────────────────
// The pointer was read, used, then overwritten with `SET pointer = :p` and no
// condition — two routings running at once picked the same agent and both
// advanced by one. This conditional update only succeeds if nobody moved the
// pointer since we read it; the caller re-reads and re-selects on failure.
export const POINTER_CAS_CONDITION = "attribute_not_exists(pointer) OR pointer = :expected";
export const POINTER_CAS_MAX_ATTEMPTS = 3;

export function pointerCasParams({ tableName, teamId, expectedPointer, newPointer, nowMs = Date.now() }) {
  if (!tableName || !teamId) throw new Error("tableName and teamId required");
  return {
    TableName:                 tableName,
    Key:                       { PK: `TEAM#${teamId}`, SK: "QUEUE#ROUND_ROBIN" },
    UpdateExpression:          "SET pointer = :p, last_updated = :t",
    ConditionExpression:       POINTER_CAS_CONDITION,
    ExpressionAttributeValues: { ":p": newPointer, ":t": nowMs, ":expected": expectedPointer ?? 0 },
  };
}

// ── Qualification on the LEAD row + hot gate (T3, 2026-10-19) ───────────────
// The ai Lambda invokes routing on EVERY turn whose output carries
// QUALIFICATION_COMPLETE, and until now every one of them paged an agent — the
// "clearly not ready" branch included — while the extracted qualification
// reached only the FUB note. Now routing (the one Lambda already writing the
// LEAD row) stores the payload on the lead and pages only when the lead is
// hot. The gate is deliberately conservative: paging stops ONLY when the
// model explicitly says is_hot=false and names no next step. A missing or
// unknown is_hot, an unparseable payload or a routing invoke without aiText
// all page as before — losing a hot lead costs more than one spurious page.
export const QUALIFICATION_FIELDS = Object.freeze(["timeline", "price_range", "pre_approved", "living_situation", "motivation", "is_hot", "next_step"]);
export const QUALIFICATION_VALUE_MAX = 300;

/** true / false for a boolean-ish payload value ("true", "yes", "false", "no" included), null for anything else (incl. "unknown"). */
export function hotFlag(v) {
  if (v === true || v === false) return v;
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "true" || s === "yes") return true;
  if (s === "false" || s === "no") return false;
  return null;
}

/** Only the known fields, strings trimmed and capped, booleans and finite numbers kept; null for a non-object. */
export function sanitizeQualification(q) {
  if (!q || typeof q !== "object" || Array.isArray(q)) return null;
  const out = {};
  for (const k of QUALIFICATION_FIELDS) {
    const v = q[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "string") { const s = v.replace(/\s+/g, " ").trim(); if (s) out[k] = s.length > QUALIFICATION_VALUE_MAX ? s.slice(0, QUALIFICATION_VALUE_MAX) : s; }
  }
  return out;
}

/**
 * Page-or-hold decision from the raw AI turn. Pure.
 *   { hot: true,  reason: "is_hot_true" | "explicit_request" | "is_hot_missing" | "unparseable", qualification }
 *   { hot: false, reason: "not_hot", qualification }
 * `qualification` is the sanitized payload, or null when none could be parsed.
 */
export function hotDecision(aiText) {
  const q = typeof aiText === "string" ? parseQualification(aiText) : null;
  const qualification = sanitizeQualification(q);
  if (!qualification) return { hot: true, reason: "unparseable", qualification: null };
  const flag = hotFlag(q.is_hot);
  if (flag === true) return { hot: true, reason: "is_hot_true", qualification };
  if (normalizeNextStep(q.next_step)) return { hot: true, reason: "explicit_request", qualification };
  if (flag === false) return { hot: false, reason: "not_hot", qualification };
  return { hot: true, reason: "is_hot_missing", qualification };
}

/**
 * UpdateItem params storing the qualification on the LEAD row. Never creates a
 * row (attribute_exists(PK)). is_hot is the normalized flag (true/false/null)
 * so the dashboard and any later reader need no string parsing; a repeated
 * QUALIFICATION_COMPLETE overwrites the map and bumps qualification_count.
 */
export function qualificationUpdateParams({ tableName, teamId, leadId, qualification, nowMs = Date.now() }) {
  if (!tableName || !teamId || !leadId) throw new Error("tableName, teamId, leadId required");
  const q = sanitizeQualification(qualification);
  if (!q) throw new Error("qualification required");
  return {
    TableName:                 tableName,
    Key:                       { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
    UpdateExpression:          "SET qualification = :q, is_hot = :h, qualified_at = :t, updated_at = :t ADD qualification_count :one",
    ConditionExpression:       "attribute_exists(PK)",
    ExpressionAttributeValues: { ":q": q, ":h": hotFlag(q.is_hot), ":t": new Date(nowMs).toISOString(), ":one": 1 },
  };
}
