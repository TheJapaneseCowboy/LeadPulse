/**
 * Pure lead-claim helpers for the dashboard Lambda — node builtins only, so
 * they are unit-testable in CI without npm install AND bundled into the
 * dashboard zip (pattern: lead_detail.mjs, roster.mjs). Tested in
 * tests/claim_token.test.mjs.
 *
 * Two routes complete a claim and MUST NOT diverge, so both go through here:
 *   • POST /v1/leads/claim        — Cognito session (authorizer claims), the
 *                                   historical dashboard route.
 *   • POST /v1/leads/claim/token  — PUBLIC (apigateway.tf leads_claim_token,
 *                                   authorization NONE). Roster agents have no
 *                                   Cognito session; the signed 180 s claim
 *                                   token from the SMS link IS the credential.
 *
 * The token is the HS256 JWT the routing / escalation Lambdas sign
 * ({ lead_id, team_id, agent_id, exp, steal? }); verifyClaimToken is the one
 * verifier both routes use. The CLAIMED write is a single conditional update
 * (routing_status = PENDING), so a replayed token, a second tap, or a race
 * between two agents all resolve to exactly one winner and a 409 for the rest.
 */
import crypto from "node:crypto";

export const CLAIM_TOKEN_ROUTE    = "POST /v1/leads/claim/token";
export const SOLO_BROKER_AGENT_ID = "SOLO_BROKER"; // routing/handoff.mjs marker (KAN-19)
export const FAILOVER_AGENT_ID    = "FAILOVER";    // routing red-zone blast marker
export const CLAIM_CONDITION      = "routing_status = :pending"; // only claim once

const INVALID = { ok: false, status: 400, error: "invalid or expired claim token" };

/**
 * Verify the HS256 claim token (same scheme as routing/jwt.mjs). Returns the
 * payload, or null on bad shape, bad signature, unparseable payload, a missing
 * / non-numeric exp, or expiry. Constant-time signature compare; `nowSec` is
 * injectable for tests.
 */
export function verifyClaimToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest("base64url");
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;   // signature mismatch
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], "base64url").toString()); } catch { return null; }
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.exp !== "number" || payload.exp < nowSec) return null;  // no expiry / expired
  return payload;
}

/**
 * Who may claim, and as whom. Pure — no I/O.
 *
 *  via "session" (POST /v1/leads/claim, unchanged rules):
 *    role must be agent|broker; the token's agent must be the caller (sub), or
 *    FAILOVER (anyone in the blast), or SOLO_BROKER completed by the tenant's
 *    broker; brokers may only complete solo claims; the token's team must be
 *    the session's team (Law 1). assigned_agent = the caller's sub.
 *
 *  via "token" (POST /v1/leads/claim/token, no session):
 *    the tenant IS the token's team_id (the tenant role is assumed with it, so
 *    IAM scopes the write to that partition); assigned_agent = the token's
 *    agent_id — a roster agent id, or the SOLO_BROKER / FAILOVER marker.
 *
 * Returns { ok: true, teamId, leadId, agentId }
 *      or { ok: false, status, error, event? }.
 */
export function claimDecision({ payload, via, teamId = null, role = null, sub = null }) {
  if (!payload || typeof payload !== "object") return INVALID;
  for (const f of ["lead_id", "team_id", "agent_id"]) {
    if (typeof payload[f] !== "string" || !payload[f]) return INVALID;        // missing field
  }

  if (via === "session") {
    if (role !== "agent" && role !== "broker") return { ok: false, status: 403, error: "agents only" };
    const soloClaim = payload.agent_id === SOLO_BROKER_AGENT_ID && role === "broker";
    if (payload.agent_id !== sub && payload.agent_id !== FAILOVER_AGENT_ID && !soloClaim) {
      return { ok: false, status: 403, error: "token not issued to this agent" };
    }
    if (role === "broker" && !soloClaim) return { ok: false, status: 403, error: "agents only" };
    if (payload.team_id !== teamId) {
      return { ok: false, status: 403, error: "forbidden", event: "CLAIM_TENANT_VIOLATION" };
    }
    return { ok: true, teamId, leadId: payload.lead_id, agentId: sub };
  }

  if (via === "token") {
    // A caller that already knows its tenant may pin it; the token must agree.
    if (teamId != null && payload.team_id !== teamId) {
      return { ok: false, status: 403, error: "forbidden", event: "CLAIM_TENANT_VIOLATION" };
    }
    return { ok: true, teamId: payload.team_id, leadId: payload.lead_id, agentId: payload.agent_id };
  }

  return { ok: false, status: 400, error: "unknown claim path" };
}

/** The one conditional CLAIMED write (UpdateCommand input) both routes send. */
export function claimParams({ tableName, teamId, leadId, agentId, nowMs }) {
  return {
    TableName:                 tableName,
    Key:                       { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
    UpdateExpression:          "SET routing_status = :s, assigned_agent = :a, claimed_at = :t",
    ConditionExpression:       CLAIM_CONDITION,
    ExpressionAttributeValues: { ":s": "CLAIMED", ":a": agentId, ":t": nowMs, ":pending": "PENDING" },
    ReturnValues:              "ALL_NEW", // the claimer gets the lead's phone back
  };
}

/** A failed condition means someone already holds the lead → 409. */
export function isAlreadyClaimed(err) {
  return err?.name === "ConditionalCheckFailedException";
}

/** Response body: lead id always; phone/name only when the row carries them. */
export function claimResponse(leadId, item) {
  const out = { claimed: true, lead_id: leadId };
  if (item?.phone) out.lead_phone = item.phone;
  if (item?.name)  out.lead_name  = item.name;
  return out;
}
