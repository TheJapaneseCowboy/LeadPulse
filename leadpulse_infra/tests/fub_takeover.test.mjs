import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  WEBHOOK_EVENTS, CLOSED_STAGES, PAUSE_REASONS, classifyFubText, pauseKey, pauseItem,
  leadPauseParams, leadResumeParams, assignmentFromPerson, leadAssignmentParams,
  isClosedStage, fubTextMessageUrl, fubPersonUrl,
} from "../lambda_src/fub_lead_worker/takeover.mjs";
import {
  selectTextLogEntries, textLogKey, textLogMarkerItem, buildFubTextMessageBody, FUB_TEXT_MESSAGES_URL,
} from "../lambda_src/crm_sync/textlog.mjs";
import { selectHandoff } from "../lambda_src/routing/handoff.mjs";
import { normalizeFubPerson, toE164 as gateE164 } from "../lambda_src/fub_lead_worker/gate.mjs";

// Human-takeover pause + FUB text-timeline mirror + assignment pinning
// (pilot week 1, PR 2). Pure modules here; the Lambda wiring is asserted by
// source contracts at the bottom so no hop can drift silently.

const TEAM = { twilio_number: "+15550001111" };
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// ── Takeover signal ───────────────────────────────────────────────────────────
test("a human FUB user's outbound text is the takeover signal", () => {
  const c = classifyFubText({ id: 9, personId: 44, userId: 7, isIncoming: false, fromNumber: "(555) 222-3333", toNumber: "555-444-5555" }, TEAM);
  assert.deepEqual(c, { kind: "human_outbound", phone: "+15554445555", fubUserId: "7", personId: "44" });
});
test("our own logged texts (team Twilio number on either side) never pause", () => {
  assert.equal(classifyFubText({ id: 1, isIncoming: false, fromNumber: "+15550001111", toNumber: "+15554445555" }, TEAM).kind, "ours");
  assert.equal(classifyFubText({ id: 2, isIncoming: true,  fromNumber: "+15554445555", toNumber: "+15550001111" }, TEAM).kind, "ours");
});
test("a lead's inbound text to an agent is not a takeover; malformed records are ignored", () => {
  assert.equal(classifyFubText({ id: 3, isIncoming: true, fromNumber: "+15554445555", toNumber: "+15552223333" }, TEAM).kind, "lead_inbound");
  assert.equal(classifyFubText(null, TEAM).kind, "ignore");
  assert.equal(classifyFubText({ id: 4, isIncoming: false }, TEAM).kind, "ignore");
});
test("isIncoming tolerates FUB's numeric/string booleans", () => {
  assert.equal(classifyFubText({ id: 5, isIncoming: 1, fromNumber: "+15554445555", toNumber: "+15552223333" }, TEAM).kind, "lead_inbound");
  assert.equal(classifyFubText({ id: 6, isIncoming: "1", fromNumber: "+15554445555", toNumber: "+15552223333" }, TEAM).kind, "lead_inbound");
});

// ── Pause records ─────────────────────────────────────────────────────────────
test("pause record is keyed like the opt-out record the ai Lambda already checks", () => {
  assert.deepEqual(pauseKey("T1", "+15554445555"), { PK: "TEAM#T1#PAUSE", SK: "+15554445555" });
  const it = pauseItem("T1", "+15554445555", { reason: PAUSE_REASONS.HUMAN_TEXT, fubUserId: "7", fubTextId: "9", nowMs: 1_700_000_000_000 });
  assert.equal(it.PK, "TEAM#T1#PAUSE");
  assert.equal(it.reason, "human_text");
  assert.equal(it.paused_at, "2023-11-14T22:13:20.000Z");
  assert.equal(it.expires_at, 1_700_000_000 + 15_552_000);
  assert.throws(() => pauseItem("T1", "+1555", {}), /reason required/);
});
test("LEAD pause/resume updates are conditional (never upsert a phantom lead)", () => {
  const p = leadPauseParams("tbl", "T1", "+15554445555", { reason: "human_text", nowIso: "2026-10-05T00:00:00.000Z" });
  assert.deepEqual(p.Key, { PK: "TEAM#T1#LEAD", SK: "LEAD#+15554445555" });
  assert.equal(p.ConditionExpression, "attribute_exists(PK)");
  assert.equal(p.ExpressionAttributeValues[":t"], true);
  const r = leadResumeParams("tbl", "T1", "+15554445555", "2026-10-05T00:00:00.000Z");
  assert.equal(r.ConditionExpression, "attribute_exists(PK)");
  assert.match(r.UpdateExpression, /ai_paused = :f/);
  assert.match(r.UpdateExpression, /REMOVE ai_paused_reason/);
});

// ── Assignment mirror ─────────────────────────────────────────────────────────
test("peopleUpdated → assigned roster key fub-<userId> + stage; closed/trash pause", () => {
  assert.deepEqual(assignmentFromPerson({ assignedUserId: 12, stage: " Hot Prospect " }), { fubUserId: "12", stage: "Hot Prospect" });
  assert.deepEqual(assignmentFromPerson({}), { fubUserId: "", stage: "" });
  const p = leadAssignmentParams("tbl", "T1", "+15554445555", { fubUserId: "12", stage: "Lead", nowIso: "x" });
  assert.equal(p.ExpressionAttributeValues[":a"], "fub-12");
  assert.match(p.UpdateExpression, /assigned_agent_id = :a/);
  const q = leadAssignmentParams("tbl", "T1", "+15554445555", { fubUserId: "", stage: "Trash", nowIso: "x" });
  assert.doesNotMatch(q.UpdateExpression, /assigned_agent_id/);   // unassigned in FUB → leave ours alone
  assert.equal(isClosedStage("Closed"), true);
  assert.equal(isClosedStage("trash "), true);
  assert.equal(isClosedStage("Lead"), false);
  assert.deepEqual(CLOSED_STAGES, ["closed", "trash"]);
});
test("routing pins the FUB-assigned agent when in rotation, else falls back to round-robin", () => {
  const agents = [
    { SK: "AGENT#fub-1", status: "ACTIVE", lpp_score: 6, phone_number: "+15550000001" },
    { SK: "AGENT#fub-2", status: "ACTIVE", lpp_score: 6, phone_number: "+15550000002" },
    { SK: "AGENT#fub-3", status: "INACTIVE", lpp_score: 6, phone_number: "+15550000003" },
  ];
  assert.equal(selectHandoff({ agents, teamMeta: {}, pointer: 0, pinnedAgentId: "fub-2" }).mode, "PINNED");
  assert.equal(selectHandoff({ agents, teamMeta: {}, pointer: 0, pinnedAgentId: "fub-2" }).selected.SK, "AGENT#fub-2");
  assert.equal(selectHandoff({ agents, teamMeta: {}, pointer: 0, pinnedAgentId: "fub-3" }).mode, "ROUND_ROBIN"); // paused agent
  assert.equal(selectHandoff({ agents, teamMeta: {}, pointer: 0, pinnedAgentId: "fub-9" }).mode, "ROUND_ROBIN"); // unknown
  assert.equal(selectHandoff({ agents, teamMeta: {}, pointer: 0 }).mode, "ROUND_ROBIN");                         // unchanged default
});

// ── FUB text-timeline mirror ──────────────────────────────────────────────────
test("text log entries are validated and keyed per (phone, direction, at)", () => {
  const ok = selectTextLogEntries([
    { direction: "in", body: "hi", at: 1 }, { direction: "out", body: "hello", at: 2 },
    { direction: "sideways", body: "x", at: 3 }, { direction: "in", body: "  ", at: 4 }, { direction: "out", body: "y" }, null,
  ]);
  assert.equal(ok.length, 2);
  assert.equal(textLogKey("+1555", { direction: "out", at: 2 }), "TEXT#+1555#out#2");
  const m = textLogMarkerItem("T1", "+1555", { direction: "out", at: 2 }, 10_000);
  assert.deepEqual([m.PK, m.SK, m.status, m.kind], ["TEAM#T1#CRMSYNC", "KEY#TEXT#+1555#out#2", "synced", "text_log"]);
});
test("FUB textMessages body: direction decides to/from, personId numeric, created ISO, body capped", () => {
  const ctx = { personId: "44", teamNumber: "+15550001111", leadPhone: "+15554445555" };
  const out = buildFubTextMessageBody({ direction: "out", body: "Hi!", at: 1_700_000_000_000 }, ctx);
  assert.deepEqual(out, { personId: 44, message: "Hi!", isIncoming: false, toNumber: "+15554445555", fromNumber: "+15550001111", created: "2023-11-14T22:13:20.000Z" });
  const inb = buildFubTextMessageBody({ direction: "in", body: "x".repeat(2000), at: 1 }, ctx);
  assert.equal(inb.isIncoming, true);
  assert.equal(inb.fromNumber, "+15554445555");
  assert.equal(inb.message.length, 1600);
  assert.equal(FUB_TEXT_MESSAGES_URL, "https://api.followupboss.com/v1/textMessages");
});

// ── Wiring contracts ──────────────────────────────────────────────────────────
test("receiver accepts the three events by default and lambda.tf pins the same list", () => {
  const recv = read("../lambda_src/fub_webhook_receiver/index.mjs");
  assert.match(recv, /"peopleCreated,peopleUpdated,textMessagesCreated"/);
  const tf = read("../lambda.tf");
  assert.match(tf, /FUB_WEBHOOK_EVENTS = "peopleCreated,peopleUpdated,textMessagesCreated"/);
  assert.deepEqual(WEBHOOK_EVENTS, ["peopleCreated", "peopleUpdated", "textMessagesCreated"]);
});
test("oauth callback registers one webhook per event (same list)", () => {
  const cb = read("../lambda_src/fub_oauth_callback/index.mjs");
  assert.match(cb, /FUB_WEBHOOK_EVENTS = \["peopleCreated", "peopleUpdated", "textMessagesCreated"\]/);
  assert.match(cb, /for \(const ev of FUB_WEBHOOK_EVENTS\)/);
  assert.match(cb, /buildWebhookRegistration\(\{ event, url \}\)/);
});
test("worker dispatches on event type and fetches the right FUB resources", () => {
  const w = read("../lambda_src/fub_lead_worker/index.mjs");
  assert.match(w, /fubEvent === "textMessagesCreated"/);
  assert.match(w, /fubEvent === "peopleUpdated"/);
  assert.match(w, /msg\.event \|\| "peopleCreated"/, "legacy queue messages without event must still enroll");
  assert.equal(fubTextMessageUrl(9), "https://api.followupboss.com/v1/textMessages/9");
  assert.equal(fubPersonUrl("x y"), "https://api.followupboss.com/v1/people/x%20y");
});
test("ai Lambda checks the pause record right after opt-out and before any model call; outbox re-checks it", () => {
  const ai = read("../lambda_src/ai/index.mjs");
  const optIdx = ai.indexOf("#OPTOUT`, SK: lead.phone");
  const pauseIdx = ai.indexOf("#PAUSE`, SK: lead.phone");
  const claudeIdx = ai.indexOf("await callModel(");   // the model call now goes through model_call.mjs
  assert.ok(optIdx > 0 && pauseIdx > optIdx && pauseIdx < claudeIdx, "pause gate out of order");
  assert.match(ai, /AI_SUPPRESSED_PAUSED/);
  assert.match(ai, /text_log: entries/);
  const ob = read("../lambda_src/conversation/outbox_flush/index.mjs");
  assert.match(ob, /#PAUSE`, SK: it\.phone/);
  assert.match(ob, /OUTBOX_SKIP_PAUSED/);
});
test("crm_sync handles the text_log contract and resume route is routed + handled + used by the UI", () => {
  const crm = read("../lambda_src/crm_sync/index.mjs");
  assert.match(crm, /Array\.isArray\(event\.text_log\)/);
  assert.match(crm, /logFubTexts\(/);
  const tf = read("../apigateway.tf");
  assert.ok(tf.includes('"POST /v1/leads/{leadId}/resume"'));
  const dash = read("../lambda_src/dashboard/index.mjs");
  assert.ok(dash.includes('route === "POST /v1/leads/{leadId}/resume"'));
  const html = read("../../code/dashboard/metrics.html");
  assert.match(html, /\/resume`, \{ method: 'POST', credentials: 'include' \}/);
  assert.match(html, /ai_paused === true/);
});

test("FUB leads are keyed by E.164 so Twilio replies and the pause record find the same row", () => {
  const n = normalizeFubPerson({ id: 1, phones: [{ value: "(512) 555-0123" }], firstName: "A", lastName: "B" }, "T1");
  assert.equal(n.phone, "+15125550123");
  assert.equal(n.lead_id, "LEAD#+15125550123");
  assert.equal(gateE164("+15125550123"), "+15125550123");   // already E.164 → unchanged (existing tests' input)
});
