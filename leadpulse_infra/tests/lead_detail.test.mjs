import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLeadId, leadDetailKeys, publicLead, fubPersonUrl, transcriptFrom, buildLeadDetail, LEAD_PUBLIC_FIELDS } from "../lambda_src/dashboard/lead_detail.mjs";
import { isAuthorized } from "../lambda_src/authorizer/auth.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

// GET /v1/leads/{leadId}: the broker's supervision view of one lead (Performance
// page drawer). Keys mirror the writers: ai/index.mjs (CONV), ai/appointment.mjs
// (APPT), fub_lead_worker (PAUSE), the resume route (LEAD#<phone>).

test("parseLeadId accepts LEAD#<e164> and bare phones, rejects junk (same rule as the resume route)", () => {
  assert.equal(parseLeadId("LEAD#+15125550100"), "+15125550100");
  assert.equal(parseLeadId("+15125550100"), "+15125550100");
  assert.equal(parseLeadId("LEAD#5125550100"), "5125550100");
  assert.equal(parseLeadId("LEAD#(512) 555-0100"), null); // must start with a digit or +, as the resume route requires
  assert.equal(parseLeadId("LEAD#../TEAM#other"), null);
  assert.equal(parseLeadId(""), null);
  assert.equal(parseLeadId(undefined), null);
  assert.equal(parseLeadId("LEAD#abc"), null);
});

test("leadDetailKeys match the partitions the product writes", () => {
  const k = leadDetailKeys("TEAM-a", "+15125550100");
  assert.deepEqual(k.lead,  { PK: "TEAM#TEAM-a#LEAD", SK: "LEAD#+15125550100" });
  assert.deepEqual(k.pause, { PK: "TEAM#TEAM-a#PAUSE", SK: "+15125550100" });
  assert.deepEqual(k.conv,  { pk: "TEAM#TEAM-a#CONV", skPrefix: "+15125550100#" });
  assert.deepEqual(k.appt,  { pk: "TEAM#TEAM-a#APPT", skPrefix: "LEAD#+15125550100#" });
  // Writers (contract): CONV SK `${phone}#${ms}` and APPT SK `${leadId}#${start}`.
  assert.ok(read("../lambda_src/ai/index.mjs").includes("PK: `TEAM#${teamId}#CONV`, SK: `${lead.phone}#${nowP}`"));
  assert.ok(read("../lambda_src/ai/appointment.mjs").includes("return { PK: `TEAM#${teamId}#APPT`, SK: `${leadId}#${start}` };"));
  assert.ok(read("../lambda_src/dashboard/index.mjs").includes("Key: { PK: `TEAM#${teamId}#PAUSE`, SK: phone }"));
});

test("publicLead strips keys, GSI attributes and anything not allow-listed", () => {
  const out = publicLead({ PK: "x", SK: "y", gsi1pk: "g", gsi1sk: "h", expires_at: 1, raw_message: "secret", team_id: "T",
    lead_id: "LEAD#+1", phone: "+1", name: "A", source: "Zillow", routing_status: "CLAIMED", assigned_agent: "fub-1", fub_person_id: 42, created_at: "2026-10-01T00:00:00Z" });
  assert.deepEqual(Object.keys(out).sort(), ["assigned_agent", "created_at", "fub_person_id", "lead_id", "name", "phone", "routing_status", "source"]);
  for (const k of ["PK", "SK", "gsi1pk", "gsi1sk", "expires_at", "raw_message", "team_id"]) assert.equal(LEAD_PUBLIC_FIELDS.includes(k), false, k);
});

test("fubPersonUrl only for numeric ids", () => {
  assert.equal(fubPersonUrl(9000001), "https://app.followupboss.com/2/people/view/9000001");
  assert.equal(fubPersonUrl("123"), "https://app.followupboss.com/2/people/view/123");
  assert.equal(fubPersonUrl(null), null);
  assert.equal(fubPersonUrl("javascript:alert(1)"), null);
  assert.equal(fubPersonUrl(""), null);
});

test("transcriptFrom orders by the sort-key timestamp and maps roles for the UI", () => {
  const phone = "+15125550100";
  const items = [
    { SK: `${phone}#1700000020000`, role: "assistant", content: "Hi, this is Sarah" },
    { SK: `${phone}#1700000010000`, role: "user", content: "Is 12 Oak St available?" },
    { SK: `${phone}#notanumber`, role: "user", content: "dropped" },
    null,
    { SK: `${phone}#1700000030000`, role: "system", content: "handoff" },
  ];
  const t = transcriptFrom(items, phone);
  assert.deepEqual(t.map((x) => x.role), ["lead", "ai", "system"]);
  assert.equal(t[0].at, "2023-11-14T22:13:30.000Z");
  assert.equal(t[1].body, "Hi, this is Sarah");
  assert.equal(t[0].channel, "sms");
  assert.deepEqual(transcriptFrom([], phone), []);
});

test("buildLeadDetail assembles lead, latest appointment first, pause and agent; null without a lead", () => {
  assert.equal(buildLeadDetail({ lead: null }), null);
  const d = buildLeadDetail({
    lead: { PK: "p", lead_id: "LEAD#+1", phone: "+1", name: "A", fub_person_id: 7, assigned_agent: "fub-9001", ai_paused: true, ai_paused_reason: "agent_text" },
    convItems: [{ SK: "+1#1700000000000", role: "user", content: "hey" }],
    apptItems: [{ start: "2026-10-07T15:00:00.000Z", agent_name: "Ava" }, { start: "2026-10-09T15:00:00.000Z", agent_name: "Ben", status: "confirmed" }],
    pause: { reason: "agent_text", paused_at: 1700000000000, fub_user_id: 9001 },
    agent: { agent_id: "fub-9001", name: "Ava Chen", phone_number: "+15005550001", gcal_credentials: { secret: true } },
  });
  assert.equal(d.lead.name, "A");
  assert.equal("PK" in d.lead, false);
  assert.equal(d.turns.length, 1);
  assert.equal(d.appointment.start, "2026-10-09T15:00:00.000Z");
  assert.equal(d.appointments.length, 2);
  assert.deepEqual(d.paused, { since: 1700000000000, reason: "agent_text", by: 9001 });
  assert.deepEqual(d.agent, { agent_id: "fub-9001", name: "Ava Chen", phone_number: "+15005550001" });
  assert.equal(d.fub_url, "https://app.followupboss.com/2/people/view/7");
  const bare = buildLeadDetail({ lead: { phone: "+1" } });
  assert.equal(bare.appointment, null); assert.equal(bare.paused, null); assert.equal(bare.agent, null); assert.equal(bare.fub_url, null);
});

// ── Contracts ─────────────────────────────────────────────────────────────────
test("route registered in apigateway.tf, handled broker-only in the dashboard Lambda, reachable by brokers at the authorizer", () => {
  assert.ok(read("../apigateway.tf").includes('"GET /v1/leads/{leadId}"'));
  const idx = read("../lambda_src/dashboard/index.mjs");
  const at = idx.indexOf('route === "GET /v1/leads/{leadId}"');
  assert.ok(at > 0);
  assert.ok(idx.slice(at, at + 400).includes('if (role !== "broker") return json(403'));
  assert.equal(isAuthorized("broker", "/v1/leads/LEAD%23%2B15125550100"), true);
});

test("Performance page opens the drawer from a lead row, calls the detail route, renders with textContent only", () => {
  const html = read("../../code/dashboard/metrics.html");
  assert.ok(html.includes("/v1/leads/${encodeURIComponent(it.lead_id || ('LEAD#' + it.phone))}`, { credentials: 'include' })"), "detail fetch");
  assert.ok(html.includes("row.addEventListener('click', () => openLead(it))"));
  assert.ok(html.includes('id="drawer"') && html.includes('id="d-turns"'));
  assert.ok(html.includes("ev.stopPropagation()"), "Resume button must not also open the drawer");
  assert.equal(/innerHTML\s*=\s*[^'"]/.test(html.replace(/innerHTML = '';/g, "")), false, "innerHTML with dynamic content");
  assert.ok(html.includes("a.rel = 'noopener'"), "FUB link opens safely");
});

test("metrics.html: the drawer starts hidden and its hidden state beats its own display rule", () => {
  const html = readFileSync(new URL("../../code/dashboard/metrics.html", import.meta.url), "utf8");
  assert.ok(/<aside class="drawer hidden" id="drawer"/.test(html), "drawer markup carries hidden");
  assert.ok(/<div class="drawer-back hidden" id="drawer-back"/.test(html), "backdrop markup carries hidden");
  const css = html.slice(0, html.indexOf("</style>"));
  const drawerRule = css.indexOf(".drawer{");
  const override   = css.indexOf(".drawer.hidden,.drawer-back.hidden{display:none}");
  assert.ok(drawerRule > 0 && override > drawerRule, ".drawer.hidden{display:none} must follow .drawer{display:flex} (regression: drawer open on load, 2026-10-06)");
});

// ── T3: the stored qualification reaches the drawer ──────────────────────────
test("publicLead passes qualification, is_hot and qualified_at through (written by routing), still no keys", () => {
  const out = publicLead({ PK: "x", SK: "y", lead_id: "LEAD#+1", phone: "+1", qualification: { timeline: "30 days", is_hot: true }, is_hot: true, qualified_at: "2026-10-19T12:00:00.000Z", qualification_count: 2 });
  assert.deepEqual(out.qualification, { timeline: "30 days", is_hot: true }); assert.equal(out.is_hot, true); assert.equal(out.qualified_at, "2026-10-19T12:00:00.000Z");
  assert.equal(out.qualification_count, undefined, "internal counter stays internal");
  assert.equal(publicLead({ lead_id: "LEAD#+1" }).is_hot, undefined, "absent stays absent (drawer shows 'not qualified yet')");
});
test("Performance page: hot/not-ready badge on rows and in the drawer, qualification block hidden until present, textContent only", () => {
  const html = read("../../code/dashboard/metrics.html");
  assert.ok(html.includes("function hotBadgeFor(lead)"));
  assert.ok(html.includes("lead.is_hot === true ? 'Hot' : 'Not ready'"));
  assert.ok(html.includes("const hotBadge = hotBadgeFor(it);"), "list rows carry the badge");
  assert.ok(html.includes("const hb = hotBadgeFor(lead); if (hb) actions.appendChild(hb);"), "drawer carries the badge");
  assert.ok(html.includes('<div class="tr-h hidden" id="d-qual-h">Qualification</div>') && html.includes('<div class="meta hidden" id="d-qual"></div>'));
  assert.ok(html.includes("metaCell('Hot lead', lead.is_hot === true ? 'Yes · agent paged' : lead.is_hot === false ? 'No · not paged' : 'Unknown · agent paged')"));
  assert.ok(html.includes("qualValue(q[k])"), "unknown values are not rendered");
  assert.ok(/\.badge\.b-hot\{/.test(html) && /\.badge\.b-hold\{/.test(html), "badge styles present");
  assert.equal(/innerHTML\s*=\s*[^'"]/.test(html.replace(/innerHTML = '';/g, "")), false, "innerHTML with dynamic content");
});
