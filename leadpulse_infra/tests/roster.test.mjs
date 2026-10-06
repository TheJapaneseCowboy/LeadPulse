import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TEAM_ROUTES, toE164, fubUsersUrl, fubPageDone, fubUsersToAgents, rosterUpsertParams,
  validateNewAgent, validateAgentPatch, agentPatchParams, canActivate,
  validateTeamProfile, teamProfileParams, sanitizeAgent, FUB_PAGE_LIMIT,
} from "../lambda_src/dashboard/roster.mjs";
import { isAuthorized } from "../lambda_src/authorizer/auth.mjs";

// Team roster + FUB import (pilot week 1). Pure module — every DynamoDB
// expression the handler sends is built and asserted here.

// ── FUB users → roster rows ───────────────────────────────────────────────────
test("fub users map to AGENT#fub-<id> rows; deleted and id-less users are skipped", () => {
  const out = fubUsersToAgents([
    { id: 12, name: "Ana Perez", email: "Ana@X.com", phone: "(555) 555-0100", role: "Agent", status: "Active" },
    { id: 13, name: "Gone", status: "Deleted" },
    { name: "no id" },
    { id: 14, email: "only@mail.com", phone: "15555550101" },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    agent_id: "fub-12", fub_user_id: "12", name: "Ana Perez", email: "ana@x.com",
    phone_number: "+15555550100", fub_role: "Agent", source: "fub",
  });
  assert.equal(out[1].name, "only@mail.com");          // falls back to email
  assert.equal(out[1].phone_number, "+15555550101");
});
test("fub user without a phone imports with empty phone (cannot be activated until one is set)", () => {
  const [a] = fubUsersToAgents([{ id: 1, name: "No Phone" }]);
  assert.equal(a.phone_number, "");
  assert.equal(canActivate([], "fub-1", 5, a.phone_number).error, "phone_required");
});
test("fub paging: url shape and termination on total / short page", () => {
  assert.equal(fubUsersUrl(0), `https://api.followupboss.com/v1/users?limit=${FUB_PAGE_LIMIT}&offset=0`);
  assert.equal(fubUsersUrl(200, 50), "https://api.followupboss.com/v1/users?limit=50&offset=200");
  assert.equal(fubPageDone({ total: 250 }, 100, 0), false);
  assert.equal(fubPageDone({ total: 250 }, 50, 200), true);
  assert.equal(fubPageDone(undefined, 100, 0), false);   // unknown total, full page → keep going
  assert.equal(fubPageDone(undefined, 7, 100), true);    // short page → done
  assert.equal(fubPageDone({ total: 0 }, 0, 0), true);
});

// ── Upsert never flips broker-owned fields ────────────────────────────────────
test("roster upsert sets contact fields but status/lpp_score/created_at only if_not_exists", () => {
  const p = rosterUpsertParams("tbl", "T1", { agent_id: "fub-9", name: "N", email: "e", phone_number: "+15555550100", fub_user_id: "9", fub_role: "Agent", source: "fub" }, 1000);
  assert.deepEqual(p.Key, { PK: "TEAM#T1", SK: "AGENT#fub-9" });
  assert.match(p.UpdateExpression, /#st = if_not_exists\(#st, :inactive\)/);
  assert.match(p.UpdateExpression, /lpp_score = if_not_exists\(lpp_score, :base\)/);
  assert.match(p.UpdateExpression, /created_at = if_not_exists\(created_at, :u\)/);
  assert.equal(p.ExpressionAttributeValues[":inactive"], "INACTIVE");
  assert.equal(p.ExpressionAttributeValues[":base"], 5.0);
  // reserved words go through names, never raw
  assert.deepEqual(p.ExpressionAttributeNames, { "#n": "name", "#st": "status", "#src": "source" });
  assert.doesNotMatch(p.UpdateExpression, /\bname =|\bstatus =|\bsource =/);
});

// ── Manual add ───────────────────────────────────────────────────────────────
test("manual add validates in order: name → phone → email, normalises to E.164", () => {
  assert.equal(validateNewAgent({}).error, "missing_name");
  assert.equal(validateNewAgent({ name: "A", phone: "123" }).error, "invalid_phone");
  assert.equal(validateNewAgent({ name: "A", phone: "5555550100", email: "nope" }).error, "invalid_email");
  const v = validateNewAgent({ name: "  Bo Li ", phone: "555-555-0100", email: "BO@X.COM" });
  assert.deepEqual(v, { ok: true, agent: { name: "Bo Li", phone_number: "+15555550100", email: "bo@x.com", fub_user_id: "", fub_role: "", source: "manual" } });
});
test("toE164 matches onboarding/profile.mjs semantics", () => {
  assert.equal(toE164("(555) 555-0100"), "+15555550100");
  assert.equal(toE164("+44 20 7946 0958"), "+442079460958");
  assert.equal(toE164(""), "");
});

// ── PATCH ────────────────────────────────────────────────────────────────────
test("patch rejects unknown status, empty patch, bad phone; accepts status + contact edits", () => {
  assert.equal(validateAgentPatch({ status: "ON" }).error, "invalid_status");
  assert.equal(validateAgentPatch({}).error, "empty_patch");
  assert.equal(validateAgentPatch({ ignored: 1 }).error, "empty_patch");
  assert.equal(validateAgentPatch({ phone: "12" }).error, "invalid_phone");
  assert.deepEqual(validateAgentPatch({ status: "active" }), { ok: true, patch: { status: "ACTIVE" } });
  assert.deepEqual(validateAgentPatch({ phone: "5555550100", name: " X " }), { ok: true, patch: { phone_number: "+15555550100", name: "X" } });
});
test("patch params are conditional on the row existing (no phantom agents)", () => {
  const p = agentPatchParams("tbl", "T1", "fub-1", { status: "ACTIVE", phone_number: "+15555550100" }, 5);
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.equal(p.UpdateExpression, "SET updated_at = :u, #st = :st, phone_number = :p");
  assert.equal(p.ReturnValues, "ALL_NEW");
  assert.deepEqual(p.Key, { PK: "TEAM#T1", SK: "AGENT#fub-1" });
});
test("patch params declare only the attribute-name aliases the expression uses (DynamoDB rejects unused ones)", () => {
  // Regression: a status-only toggle ("put in rotation") carried #n unused and
  // DynamoDB answered "Value provided in ExpressionAttributeNames unused in
  // expressions: keys: {#n}" → 500 (dev, 2026-10-06).
  const used = (p) => Object.keys(p.ExpressionAttributeNames ?? {}).filter((k) => p.UpdateExpression.includes(k));
  const statusOnly = agentPatchParams("tbl", "T1", "a", { status: "ACTIVE" }, 5);
  assert.deepEqual(statusOnly.ExpressionAttributeNames, { "#st": "status" });
  assert.deepEqual(used(statusOnly), ["#st"]);
  const nameOnly = agentPatchParams("tbl", "T1", "a", { name: "Mia" }, 5);
  assert.deepEqual(nameOnly.ExpressionAttributeNames, { "#n": "name" });
  const both = agentPatchParams("tbl", "T1", "a", { name: "Mia", status: "INACTIVE" }, 5);
  assert.deepEqual(both.ExpressionAttributeNames, { "#st": "status", "#n": "name" });
  const phoneOnly = agentPatchParams("tbl", "T1", "a", { phone_number: "+15555550100" }, 5);
  assert.equal("ExpressionAttributeNames" in phoneOnly, false, "no alias map at all when no alias is used (an empty map is also rejected)");
  for (const p of [statusOnly, nameOnly, both, phoneOnly]) {
    for (const k of Object.keys(p.ExpressionAttributeNames ?? {})) assert.ok(p.UpdateExpression.includes(k), `${k} declared but unused`);
  }
});

// ── Seat cap ─────────────────────────────────────────────────────────────────
test("activation enforces max_agents, ignoring the agent being toggled, and requires a phone", () => {
  const roster = [
    { SK: "AGENT#a", agent_id: "a", status: "ACTIVE" },
    { SK: "AGENT#b", agent_id: "b", status: "ACTIVE" },
    { SK: "AGENT#c", agent_id: "c", status: "INACTIVE" },
  ];
  assert.deepEqual(canActivate(roster, "c", 2, "+1555"), { ok: false, error: "max_agents_reached", active: 2, max: 2 });
  assert.deepEqual(canActivate(roster, "c", 3, "+1555"), { ok: true, active: 2, max: 3 });
  assert.equal(canActivate(roster, "a", 2, "+1555").ok, true);              // re-activating an active agent is a no-op on the count
  assert.equal(canActivate(roster, "c", "garbage", "+1555").max, 1);        // legacy METADATA without max_agents → 1 seat
  assert.equal(canActivate([], "c", 5, "").error, "phone_required");
});

// ── Team profile ─────────────────────────────────────────────────────────────
test("profile accepts any subset of the three AI-prompt fields, rejects blanks and empty bodies", () => {
  assert.equal(validateTeamProfile({}).error, "empty_profile");
  assert.equal(validateTeamProfile({ brokerage_name: "  " }).error, "empty_brokerage_name");
  assert.equal(validateTeamProfile({ unknown: "x" }).error, "empty_profile");
  const v = validateTeamProfile({ brokerage_name: " Acme Realty ", ai_persona_name: "Sarah" });
  assert.deepEqual(v, { ok: true, fields: { brokerage_name: "Acme Realty", ai_persona_name: "Sarah" } });
  const p = teamProfileParams("tbl", "T1", v.fields, 9);
  assert.deepEqual(p.Key, { PK: "TEAM#T1", SK: "METADATA" });
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.equal(p.UpdateExpression, "SET updated_at = :u, brokerage_name = :brokerage_name, ai_persona_name = :ai_persona_name");
});
test("profile field names are exactly what ai/index.mjs reads", () => {
  const ai = readFileSync(new URL("../lambda_src/ai/index.mjs", import.meta.url), "utf8");
  for (const k of ["ai_persona_name", "agent_name", "brokerage_name"]) assert.ok(ai.includes(`team.${k}`), `ai/index.mjs no longer reads team.${k}`);
});

// ── Output shape ─────────────────────────────────────────────────────────────
test("sanitizeAgent never leaks gcal_credentials and fills legacy defaults", () => {
  const out = sanitizeAgent({ PK: "TEAM#T1", SK: "AGENT#sub-1", name: "A", gcal_credentials: { refresh_token: "SECRET" } });
  assert.equal(JSON.stringify(out).includes("SECRET"), false);
  assert.equal(out.gcal_connected, true);
  assert.equal(out.agent_id, "sub-1");
  assert.equal(out.status, "INACTIVE");
  assert.equal(out.lpp_score, 5.0);
  assert.equal(out.source, "manual");
});

// ── Contracts: routes exist in API Gateway, are broker-only, and the UI calls them ──
const tf    = readFileSync(new URL("../apigateway.tf", import.meta.url), "utf8");
const index = readFileSync(new URL("../lambda_src/dashboard/index.mjs", import.meta.url), "utf8");
const html  = readFileSync(new URL("../../code/dashboard/team.html", import.meta.url), "utf8");
test("every team route is in apigateway.tf dashboard_routes and handled by the dashboard Lambda", () => {
  for (const r of TEAM_ROUTES) {
    assert.ok(tf.includes(`"${r}"`), `${r} missing from apigateway.tf dashboard_routes`);
    assert.ok(index.includes(`route === "${r}"`), `${r} not handled in dashboard/index.mjs`);
  }
});
test("team routes are broker-only at the authorizer (prefix rules) ", () => {
  for (const r of TEAM_ROUTES) {
    assert.equal(isAuthorized("broker", r), true, r);
    assert.equal(isAuthorized("agent", r), false, r);
  }
});
test("team page calls the real routes with the session cookie and renders with textContent only", () => {
  for (const p of ["/v1/agents", "/v1/agents/import", "/v1/team/profile", "/v1/team/status"]) assert.ok(html.includes(p), p);
  assert.match(html, /credentials:\s*'include'/);
  assert.ok(html.includes("'PATCH'") || html.includes("api('PATCH'"), "in-rotation toggle must PATCH");
  assert.equal(/innerHTML\s*=\s*[^'"]/.test(html.replace(/innerHTML = '';/g, "")), false, "innerHTML with dynamic content");
});
test("dashboard nav links to the Team page from both existing pages", () => {
  for (const f of ["index.html", "metrics.html"]) {
    const page = readFileSync(new URL(`../../code/dashboard/${f}`, import.meta.url), "utf8");
    assert.ok(page.includes('href="/dashboard/team.html"'), `${f} has no Team link`);
  }
});
