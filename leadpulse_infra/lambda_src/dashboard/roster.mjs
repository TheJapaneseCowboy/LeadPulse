/**
 * Pure team-roster helpers for the dashboard Lambda — node builtins only, so
 * they unit-test in CI (tests/roster.test.mjs) and bundle beside index.mjs.
 *
 * Owns the shape of the TEAM#<teamId> / AGENT#<agentId> roster item that the
 * routing, escalation and LPP code already read:
 *   status        "ACTIVE" | "INACTIVE"   (routing eligibility: ACTIVE only)
 *   phone_number  E.164                   (routing/escalation SMS target)
 *   lpp_score     number, 5.0 baseline    (routing eligibility: >= 4.0)
 * plus the fields this module adds: name, email, fub_user_id, fub_role,
 * source ("fub" | "manual"), created_at, updated_at.
 *
 * Imported agents are keyed AGENT#fub-<fubUserId>. They never log in during
 * the pilot (handoff is SMS + FUB), so the key is stable across re-imports and
 * never collides with a Cognito sub (which is a UUID).
 */

/** Routes this module backs — must match apigateway.tf dashboard_routes (tested). */
export const TEAM_ROUTES = [
  "GET /v1/agents",
  "POST /v1/agents",
  "POST /v1/agents/import",
  "PATCH /v1/agents/{agentId}",
  "DELETE /v1/agents/{agentId}",
  "PUT /v1/team/profile",
  "POST /v1/team/mock", // dev real/mock switch opt-in (mock_view.mjs)
];
export const AGENT_STATUSES = ["ACTIVE", "INACTIVE"];
export const FUB_USERS_URL = "https://api.followupboss.com/v1/users";
export const FUB_PAGE_LIMIT = 100;
export const MAX_FUB_PAGES = 20; // 2,000 users — far above any team this product targets
const MAX_FIELD_LEN = 120;

/** Best-effort E.164 (US default). Same rules as onboarding/profile.mjs. */
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

const clean = (v) => String(v ?? "").trim().slice(0, MAX_FIELD_LEN);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const dialable = (p) => p.replace(/\D/g, "").length >= 10;

/** Paged FUB users URL. */
export function fubUsersUrl(offset = 0, limit = FUB_PAGE_LIMIT) {
  return `${FUB_USERS_URL}?limit=${limit}&offset=${offset}`;
}

/**
 * True when a FUB users page is the last one. FUB returns
 * `_metadata: { offset, limit, total }`; a short page is also terminal.
 */
export function fubPageDone(meta, received, offset) {
  if (!received) return true;
  const total = Number(meta?.total);
  if (Number.isFinite(total) && total > 0) return offset + received >= total;
  return received < FUB_PAGE_LIMIT;
}

/**
 * FUB user records → roster field sets. Skips deleted users and anyone with no
 * FUB id. Status is NOT set here: an import must never flip a broker's
 * in-rotation choices, so status/lpp_score are written with if_not_exists.
 */
export function fubUsersToAgents(users = []) {
  const out = [];
  for (const u of users) {
    if (!u || u.id == null) continue;
    if (String(u.status ?? "").toLowerCase() === "deleted") continue;
    out.push({
      agent_id:     `fub-${u.id}`,
      fub_user_id:  String(u.id),
      name:         clean(u.name) || clean(u.email) || `FUB user ${u.id}`,
      email:        clean(u.email).toLowerCase(),
      phone_number: toE164(u.phone),
      fub_role:     clean(u.role),
      source:       "fub",
    });
  }
  return out;
}

/**
 * UpdateCommand input that upserts one roster row WITHOUT touching the
 * broker-owned fields (status, lpp_score, created_at) when the row exists.
 * `name`, `status`, `source` are DynamoDB reserved words → attribute names.
 */
export function rosterUpsertParams(tableName, teamId, a, nowMs) {
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${a.agent_id}` },
    UpdateExpression: [
      "SET agent_id = :id, #n = :n, email = :e, phone_number = :p, fub_user_id = :f,",
      "fub_role = :r, #src = :s, updated_at = :u,",
      "#st = if_not_exists(#st, :inactive), lpp_score = if_not_exists(lpp_score, :base),",
      "created_at = if_not_exists(created_at, :u)",
    ].join(" "),
    ExpressionAttributeNames: { "#n": "name", "#st": "status", "#src": "source" },
    ExpressionAttributeValues: {
      ":id": a.agent_id, ":n": a.name, ":e": a.email ?? "", ":p": a.phone_number ?? "",
      ":f": a.fub_user_id ?? "", ":r": a.fub_role ?? "", ":s": a.source,
      ":u": nowMs, ":inactive": "INACTIVE", ":base": 5.0,
    },
  };
}

/** Manual add: name required, phone must be dialable, email optional. */
export function validateNewAgent(body = {}) {
  const name  = clean(body.name);
  const phone = toE164(body.phone ?? body.phone_number);
  const email = clean(body.email).toLowerCase();
  if (!name)                    return { ok: false, error: "missing_name" };
  if (!dialable(phone))         return { ok: false, error: "invalid_phone" };
  if (email && !isEmail(email)) return { ok: false, error: "invalid_email" };
  return { ok: true, agent: { name, phone_number: phone, email, fub_user_id: "", fub_role: "", source: "manual" } };
}

/** PATCH body: status and/or phone/name/email. Unknown fields are ignored. */
export function validateAgentPatch(body = {}) {
  const patch = {};
  if (body.status !== undefined) {
    const s = String(body.status).toUpperCase();
    if (!AGENT_STATUSES.includes(s)) return { ok: false, error: "invalid_status" };
    patch.status = s;
  }
  if (body.phone !== undefined || body.phone_number !== undefined) {
    const p = toE164(body.phone ?? body.phone_number);
    if (!dialable(p)) return { ok: false, error: "invalid_phone" };
    patch.phone_number = p;
  }
  if (body.name !== undefined) {
    const n = clean(body.name);
    if (!n) return { ok: false, error: "missing_name" };
    patch.name = n;
  }
  if (body.email !== undefined) {
    const e = clean(body.email).toLowerCase();
    if (e && !isEmail(e)) return { ok: false, error: "invalid_email" };
    patch.email = e;
  }
  if (!Object.keys(patch).length) return { ok: false, error: "empty_patch" };
  return { ok: true, patch };
}

/** UpdateCommand input for a validated PATCH (no upsert of a phantom agent). */
export function agentPatchParams(tableName, teamId, agentId, patch, nowMs) {
  const values = { ":u": nowMs };
  const sets = ["updated_at = :u"];
  // DynamoDB rejects the whole update when ExpressionAttributeNames carries an
  // alias the expression does not use ("Value provided in
  // ExpressionAttributeNames unused in expressions"), so only the aliases this
  // patch references are declared. A status-only toggle used to fail here.
  const names = {};
  if (patch.status       !== undefined) { sets.push("#st = :st");         values[":st"] = patch.status;       names["#st"] = "status"; }
  if (patch.phone_number !== undefined) { sets.push("phone_number = :p"); values[":p"]  = patch.phone_number; }
  if (patch.name         !== undefined) { sets.push("#n = :n");           values[":n"]  = patch.name;         names["#n"]  = "name"; }
  if (patch.email        !== undefined) { sets.push("email = :e");        values[":e"]  = patch.email; }
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
    UpdateExpression: "SET " + sets.join(", "),
    ConditionExpression: "attribute_exists(PK)",
    ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
    ExpressionAttributeValues: values,
    ReturnValues: "ALL_NEW",
  };
}

/**
 * May this agent go ACTIVE? Enforces the plan ceiling (METADATA.max_agents)
 * and the routing precondition (a dialable phone — routing filters on it, so
 * an ACTIVE agent without a phone is a silent lead sink).
 */
export function canActivate(agents, agentId, maxAgents, phoneAfterPatch) {
  const max = Number(maxAgents) > 0 ? Number(maxAgents) : 1;
  const active = agents.filter((a) => a.status === "ACTIVE" && a.agent_id !== agentId && a.SK !== `AGENT#${agentId}`).length;
  if (!phoneAfterPatch) return { ok: false, error: "phone_required", active, max };
  if (active + 1 > max) return { ok: false, error: "max_agents_reached", active, max };
  return { ok: true, active, max };
}

/** PUT /v1/team/profile: the three fields the AI prompt reads (ai/index.mjs). */
export function validateTeamProfile(body = {}) {
  const fields = {};
  for (const k of ["brokerage_name", "agent_name", "ai_persona_name"]) {
    if (body[k] === undefined) continue;
    const v = clean(body[k]);
    if (!v) return { ok: false, error: `empty_${k}` };
    fields[k] = v;
  }
  if (!Object.keys(fields).length) return { ok: false, error: "empty_profile" };
  return { ok: true, fields };
}

export function teamProfileParams(tableName, teamId, fields, nowMs) {
  const sets = ["updated_at = :u"];
  const values = { ":u": nowMs };
  for (const [k, v] of Object.entries(fields)) { sets.push(`${k} = :${k}`); values[`:${k}`] = v; }
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "SET " + sets.join(", "),
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: values,
  };
}

/**
 * API shape of a roster row. Never leaks gcal_credentials (OAuth refresh
 * tokens) or the raw keys; exposes a boolean instead.
 */
export function sanitizeAgent(item = {}) {
  const agentId = item.agent_id ?? String(item.SK ?? "").replace(/^AGENT#/, "");
  return {
    agent_id:       agentId,
    name:           item.name ?? "",
    email:          item.email ?? "",
    phone_number:   item.phone_number ?? "",
    status:         item.status ?? "INACTIVE",
    lpp_score:      typeof item.lpp_score === "number" ? item.lpp_score : 5.0,
    source:         item.source ?? (item.fub_user_id ? "fub" : "manual"),
    fub_user_id:    item.fub_user_id ?? "",
    fub_role:       item.fub_role ?? "",
    gcal_connected: Boolean(item.gcal_credentials?.refresh_token || item.gcal_credentials?.access_token),
    created_at:     item.created_at ?? null,
    updated_at:     item.updated_at ?? null,
  };
}
