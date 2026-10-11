import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { signToken, verifyToken } from "../lambda_src/routing/jwt.mjs";
import {
  CLAIM_TOKEN_ROUTE, SOLO_BROKER_AGENT_ID, FAILOVER_AGENT_ID, CLAIM_CONDITION,
  verifyClaimToken, claimDecision, claimParams, isAlreadyClaimed, claimResponse,
} from "../lambda_src/dashboard/claim.mjs";

// The claim-token integrity the lead loop depends on (routing signs; escalation
// and dashboard verify with the same scheme). Security threat model: a forged or
// replayed claim link must not pass.
const SECRET = "unit-test-signing-secret";
const future = Math.floor(Date.now() / 1000) + 180;

test("round-trips a valid claim token", () => {
  const payload = { lead_id: "LEAD#+15551234567", team_id: "t1", agent_id: "a1", exp: future };
  assert.deepEqual(verifyToken(signToken(payload, SECRET), SECRET), payload);
});

test("rejects a token signed with a different secret", () => {
  const token = signToken({ lead_id: "x", exp: future }, SECRET);
  assert.equal(verifyToken(token, "wrong-secret"), null);
});

test("rejects a tampered payload (agent escalation attempt)", () => {
  const token = signToken({ agent_id: "a1", exp: future }, SECRET);
  const [h, , s] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ agent_id: "attacker", exp: future })).toString("base64url");
  assert.equal(verifyToken(`${h}.${forged}.${s}`, SECRET), null);
});

test("rejects an expired token", () => {
  const token = signToken({ lead_id: "x", exp: Math.floor(Date.now() / 1000) - 1 }, SECRET);
  assert.equal(verifyToken(token, SECRET), null);
});

test("rejects malformed tokens", () => {
  for (const bad of ["not.a.token.x", "only-one-part", "", null, undefined]) {
    assert.equal(verifyToken(bad, SECRET), null);
  }
});

test("expiry is evaluated against the injectable clock", () => {
  const token = signToken({ exp: 1000 }, SECRET);
  assert.ok(verifyToken(token, SECRET, 999));          // valid just before exp
  assert.equal(verifyToken(token, SECRET, 1001), null); // expired just after
});

// ═══════════════════════════════════════════════════════════════════════════════
// Dashboard side: the ONE verifier + claim decision both claim routes use
// (lambda_src/dashboard/claim.mjs). The public token route has no session, so
// every field it relies on must come from the signed token — and a token for
// tenant B must never produce a write keyed on tenant A.
// ═══════════════════════════════════════════════════════════════════════════════
const PAYLOAD = { lead_id: "LEAD#+15551234567", team_id: "t1", agent_id: "agent-sub-1", exp: future };
const NOW     = Math.floor(Date.now() / 1000);

test("dashboard verifier: accepts a token signed by the routing scheme", () => {
  assert.deepEqual(verifyClaimToken(signToken(PAYLOAD, SECRET), SECRET), PAYLOAD);
});

test("dashboard verifier: rejects an expired token (boundary on the injectable clock)", () => {
  const token = signToken({ ...PAYLOAD, exp: 1000 }, SECRET);
  assert.ok(verifyClaimToken(token, SECRET, 1000));           // valid at exp
  assert.equal(verifyClaimToken(token, SECRET, 1001), null);  // expired just after
  assert.equal(verifyClaimToken(signToken({ ...PAYLOAD, exp: NOW - 1 }, SECRET), SECRET), null);
});

test("dashboard verifier: rejects a bad signature, a tampered payload and a wrong secret", () => {
  const token = signToken(PAYLOAD, SECRET);
  const [h, p, s] = token.split(".");
  assert.equal(verifyClaimToken(token, "other-secret"), null);
  assert.equal(verifyClaimToken(`${h}.${p}.${s.slice(0, -2)}xx`, SECRET), null);
  const forged = Buffer.from(JSON.stringify({ ...PAYLOAD, team_id: "victim" })).toString("base64url");
  assert.equal(verifyClaimToken(`${h}.${forged}.${s}`, SECRET), null);
  assert.equal(verifyClaimToken(`${h}.${p}.`, SECRET), null);          // empty signature
});

test("dashboard verifier: rejects the wrong part count and non-string input", () => {
  for (const bad of ["a.b", "a.b.c.d", "", "nodots", null, undefined, 42, {}]) {
    assert.equal(verifyClaimToken(bad, SECRET), null, String(bad));
  }
});

test("dashboard verifier: rejects a token with no exp, a non-numeric exp, or a non-object payload", () => {
  const { exp, ...noExp } = PAYLOAD;
  assert.equal(verifyClaimToken(signToken(noExp, SECRET), SECRET), null, "missing exp must not be 'never expires'");
  assert.equal(verifyClaimToken(signToken({ ...PAYLOAD, exp: String(future) }, SECRET), SECRET), null);
  assert.equal(verifyClaimToken(signToken("just-a-string", SECRET), SECRET), null);
  assert.equal(verifyClaimToken(signToken(null, SECRET), SECRET), null);
  // Unparseable payload with a VALID signature over it.
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const junk = Buffer.from("{not json").toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(`${h}.${junk}`).digest("base64url");
  assert.equal(verifyClaimToken(`${h}.${junk}.${sig}`, SECRET), null);
});

// ── claimDecision: token path (public route) ─────────────────────────────────
test("claimDecision/token: a valid token claims for the token's tenant and agent", () => {
  const d = claimDecision({ payload: PAYLOAD, via: "token" });
  assert.deepEqual(d, { ok: true, teamId: "t1", leadId: "LEAD#+15551234567", agentId: "agent-sub-1" });
});

test("claimDecision/token: SOLO_BROKER and FAILOVER marker tokens claim as the marker; steal flag is irrelevant", () => {
  assert.equal(claimDecision({ payload: { ...PAYLOAD, agent_id: SOLO_BROKER_AGENT_ID }, via: "token" }).agentId, SOLO_BROKER_AGENT_ID);
  assert.equal(claimDecision({ payload: { ...PAYLOAD, agent_id: FAILOVER_AGENT_ID }, via: "token" }).agentId, FAILOVER_AGENT_ID);
  // Escalation steal tokens carry steal:true — same decision as a plain token.
  assert.deepEqual(claimDecision({ payload: { ...PAYLOAD, steal: true }, via: "token" }), claimDecision({ payload: PAYLOAD, via: "token" }));
});

test("claimDecision/token: null payload (failed verification) → 400, never a write", () => {
  for (const payload of [null, undefined, "str", 7]) {
    const d = claimDecision({ payload, via: "token" });
    assert.equal(d.ok, false);
    assert.equal(d.status, 400);
  }
});

test("claimDecision/token: a token missing lead_id, team_id or agent_id → 400", () => {
  for (const f of ["lead_id", "team_id", "agent_id"]) {
    const { [f]: _omit, ...missing } = PAYLOAD;
    const d = claimDecision({ payload: missing, via: "token" });
    assert.equal(d.ok, false, f);
    assert.equal(d.status, 400, f);
    for (const bad of ["", 12, null, {}]) {
      assert.equal(claimDecision({ payload: { ...PAYLOAD, [f]: bad }, via: "token" }).status, 400, `${f}=${JSON.stringify(bad)}`);
    }
  }
});

test("claimDecision/token: cross-tenant — a pinned tenant that disagrees with the token is refused", () => {
  const d = claimDecision({ payload: PAYLOAD, via: "token", teamId: "t2" });
  assert.equal(d.ok, false);
  assert.equal(d.status, 403);
  assert.equal(d.event, "CLAIM_TENANT_VIOLATION");
  // And the write for an accepted token is ALWAYS keyed on the token's team.
  const ok = claimDecision({ payload: { ...PAYLOAD, team_id: "t2" }, via: "token" });
  assert.equal(claimParams({ tableName: "tbl", ...ok, nowMs: 1 }).Key.PK, "TEAM#t2#LEAD");
});

test("claimDecision: an unknown via is refused", () => {
  assert.equal(claimDecision({ payload: PAYLOAD, via: "magic" }).ok, false);
  assert.equal(claimDecision({ payload: PAYLOAD }).ok, false);
});

// ── claimDecision: session path (POST /v1/leads/claim, historical rules) ───
test("claimDecision/session: the agent named in the token claims as their own sub", () => {
  const d = claimDecision({ payload: PAYLOAD, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-1" });
  assert.deepEqual(d, { ok: true, teamId: "t1", leadId: "LEAD#+15551234567", agentId: "agent-sub-1" });
});

test("claimDecision/session: another agent cannot use this agent's link", () => {
  const d = claimDecision({ payload: PAYLOAD, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-2" });
  assert.equal(d.status, 403);
  assert.equal(d.error, "token not issued to this agent");
});

test("claimDecision/session: FAILOVER tokens are claimable by any agent, recorded as the claimer", () => {
  const d = claimDecision({ payload: { ...PAYLOAD, agent_id: FAILOVER_AGENT_ID }, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-9" });
  assert.equal(d.ok, true);
  assert.equal(d.agentId, "agent-sub-9");
});

test("claimDecision/session: SOLO_BROKER tokens — broker completes them; brokers cannot use agent tokens; agents cannot use solo tokens", () => {
  const solo = { ...PAYLOAD, agent_id: SOLO_BROKER_AGENT_ID };
  const ok = claimDecision({ payload: solo, via: "session", teamId: "t1", role: "broker", sub: "broker-sub" });
  assert.equal(ok.ok, true);
  assert.equal(ok.agentId, "broker-sub");
  assert.equal(claimDecision({ payload: PAYLOAD, via: "session", teamId: "t1", role: "broker", sub: "broker-sub" }).status, 403);
  assert.equal(claimDecision({ payload: solo, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-1" }).status, 403);
});

test("claimDecision/session: unknown role → 403; cross-tenant token → 403 + CLAIM_TENANT_VIOLATION", () => {
  assert.equal(claimDecision({ payload: PAYLOAD, via: "session", teamId: "t1", role: "viewer", sub: "agent-sub-1" }).status, 403);
  const d = claimDecision({ payload: { ...PAYLOAD, team_id: "t2" }, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-1" });
  assert.equal(d.status, 403);
  assert.equal(d.event, "CLAIM_TENANT_VIOLATION");
});

test("claimDecision/session: null payload and missing fields → 400 before any role logic", () => {
  assert.equal(claimDecision({ payload: null, via: "session", teamId: "t1", role: "agent", sub: "x" }).status, 400);
  const { lead_id: _l, ...noLead } = PAYLOAD;
  assert.equal(claimDecision({ payload: noLead, via: "session", teamId: "t1", role: "agent", sub: "agent-sub-1" }).status, 400);
});

// ── The one conditional write + replay ──────────────────────────────────────
test("claimParams: conditional CLAIMED write on the tenant's LEAD row, returns the new row", () => {
  const p = claimParams({ tableName: "tbl", teamId: "t1", leadId: "LEAD#+15551234567", agentId: "agent-sub-1", nowMs: 1234 });
  assert.equal(p.TableName, "tbl");
  assert.deepEqual(p.Key, { PK: "TEAM#t1#LEAD", SK: "LEAD#+15551234567" });
  assert.equal(p.ConditionExpression, CLAIM_CONDITION);
  assert.equal(p.ConditionExpression, "routing_status = :pending");
  assert.match(p.UpdateExpression, /routing_status = :s/);
  assert.match(p.UpdateExpression, /assigned_agent = :a/);
  assert.match(p.UpdateExpression, /claimed_at = :t/);
  assert.deepEqual(p.ExpressionAttributeValues, { ":s": "CLAIMED", ":a": "agent-sub-1", ":t": 1234, ":pending": "PENDING" });
  assert.equal(p.ReturnValues, "ALL_NEW");
});

// Minimal DynamoDB conditional-update semantics for the exact expression the
// claim uses, so the replay guarantee is proven at the pure level.
function applyConditionalUpdate(table, p) {
  const key  = `${p.Key.PK}|${p.Key.SK}`;
  const item = table.get(key);
  const v    = p.ExpressionAttributeValues;
  const [attr, , ref] = p.ConditionExpression.split(" ");
  if (!item || item[attr] !== v[ref]) { const e = new Error("The conditional request failed"); e.name = "ConditionalCheckFailedException"; throw e; }
  const next = { ...item, routing_status: v[":s"], assigned_agent: v[":a"], claimed_at: v[":t"] };
  table.set(key, next);
  return { Attributes: next };
}
const seeded = () => new Map([["TEAM#t1#LEAD|LEAD#+15551234567", { PK: "TEAM#t1#LEAD", SK: "LEAD#+15551234567", routing_status: "PENDING", phone: "+15551234567", name: "Jane Doe" }]]);

test("replay: the first claim wins, the second POST of the SAME token hits the PENDING condition → 409", () => {
  const table = seeded();
  const d = claimDecision({ payload: PAYLOAD, via: "token" });
  const first = applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...d, nowMs: 1 }));
  assert.equal(first.Attributes.routing_status, "CLAIMED");
  assert.equal(first.Attributes.assigned_agent, "agent-sub-1");
  let err;
  try { applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...d, nowMs: 2 })); } catch (e) { err = e; }
  assert.ok(isAlreadyClaimed(err), "second claim must fail the condition");
  assert.equal(table.get("TEAM#t1#LEAD|LEAD#+15551234567").assigned_agent, "agent-sub-1", "winner is not overwritten");
});

test("race: two different agents' tokens for one lead — exactly one wins, the other gets 409", () => {
  const table = seeded();
  const a = claimDecision({ payload: PAYLOAD, via: "token" });
  const b = claimDecision({ payload: { ...PAYLOAD, agent_id: "agent-sub-2" }, via: "token" });
  applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...b, nowMs: 1 }));
  let err;
  try { applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...a, nowMs: 2 })); } catch (e) { err = e; }
  assert.ok(isAlreadyClaimed(err));
  assert.equal(table.get("TEAM#t1#LEAD|LEAD#+15551234567").assigned_agent, "agent-sub-2");
});

test("a token for a lead that does not exist, or for a tenant that does not hold it, never writes", () => {
  const table = seeded();
  const ghost = claimDecision({ payload: { ...PAYLOAD, lead_id: "LEAD#+10000000000" }, via: "token" });
  assert.throws(() => applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...ghost, nowMs: 1 })), (e) => isAlreadyClaimed(e));
  const other = claimDecision({ payload: { ...PAYLOAD, team_id: "t2" }, via: "token" });
  assert.throws(() => applyConditionalUpdate(table, claimParams({ tableName: "tbl", ...other, nowMs: 1 })), (e) => isAlreadyClaimed(e));
  assert.equal(table.get("TEAM#t1#LEAD|LEAD#+15551234567").routing_status, "PENDING");
});

test("isAlreadyClaimed: only the conditional-check failure maps to 409", () => {
  assert.equal(isAlreadyClaimed({ name: "ConditionalCheckFailedException" }), true);
  assert.equal(isAlreadyClaimed({ name: "ProvisionedThroughputExceededException" }), false);
  assert.equal(isAlreadyClaimed(new Error("boom")), false);
  assert.equal(isAlreadyClaimed(null), false);
  assert.equal(isAlreadyClaimed(undefined), false);
});

test("claimResponse: lead id always; phone and name only when the row has them", () => {
  assert.deepEqual(claimResponse("LEAD#+1", { phone: "+15551234567", name: "Jane Doe" }), { claimed: true, lead_id: "LEAD#+1", lead_phone: "+15551234567", lead_name: "Jane Doe" });
  assert.deepEqual(claimResponse("LEAD#+1", { phone: "+15551234567" }), { claimed: true, lead_id: "LEAD#+1", lead_phone: "+15551234567" });
  assert.deepEqual(claimResponse("LEAD#+1", {}), { claimed: true, lead_id: "LEAD#+1" });
  assert.deepEqual(claimResponse("LEAD#+1", null), { claimed: true, lead_id: "LEAD#+1" });
});

// ── Handler wiring: public route dispatched before the tenant check, POST only ──
const dash = readFileSync(new URL("../lambda_src/dashboard/index.mjs", import.meta.url), "utf8");

test("dashboard handler: POST /v1/leads/claim/token is dispatched BEFORE the 'no tenant context' check", () => {
  const dispatchAt = dash.indexOf(`route === "${CLAIM_TOKEN_ROUTE}"`);
  const claimsAt   = dash.indexOf("no tenant context");
  assert.ok(dispatchAt > 0, "token route is dispatched");
  assert.ok(claimsAt > 0);
  assert.ok(dispatchAt < claimsAt, "public route must not require authorizer claims");
  assert.ok(dispatchAt > dash.indexOf("export const handler"), "dispatch is inside the handler");
});

test("dashboard handler: no GET variant of the claim route exists; both claim routes share the helpers", () => {
  assert.equal(dash.includes('"GET /v1/leads/claim'), false, "a GET must never claim");
  assert.equal(/route === "GET \/v1\/leads\/claim/.test(dash), false);
  assert.ok(dash.includes('route === "POST /v1/leads/claim"'), "session route still handled");
  assert.ok(dash.includes('from "./claim.mjs"'), "claim helpers imported from the pure module");
  assert.equal(/function verifyClaimToken\s*\(/.test(dash), false, "no second verifier copy in the handler");
  assert.equal((dash.match(/return performClaim\(doc, \{/g) ?? []).length, 2, "both routes go through performClaim");
  assert.equal(/ConditionExpression:\s*"routing_status = :pending"/.test(dash), false, "the conditional write lives only in claim.mjs");
  assert.ok(/via: "token"/.test(dash) && /via: "session"/.test(dash), "LEAD_CLAIMED carries via");
});
