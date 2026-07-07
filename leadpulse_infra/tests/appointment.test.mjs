import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appointmentKey, buildAppointmentItem, buildConversionEvent, toCrmAppointment,
  toStrictISO, APPT_PUT_CONDITION, APPT_STATUS_CONFIRMED, APPT_TTL_SECONDS,
} from "../lambda_src/ai/appointment.mjs";
import { normalizeAppointment } from "../lambda_src/crm_sync/writeback.mjs";
import { computeMetrics } from "../lambda_src/dashboard/metrics.mjs";

// KAN-32: APPT record schema + idempotent writer helpers + conversion event.

const NOW = Date.UTC(2026, 6, 7, 12, 0, 0); // 2026-07-07T12:00:00Z
const START = "2026-07-08T15:00:00.000Z";
const args = (over = {}) => ({
  teamId: "t1", leadId: "LEAD#+15551234567", phone: "+15551234567", leadName: "Jane Buyer",
  agentId: "agent-1", agentName: "Alex Agent",
  startISO: START, endISO: "2026-07-08T15:30:00.000Z",
  propertyAddress: "123 Main St", nowMs: NOW, ...over,
});

// ── Key shape: must match the partition the dashboard already queries ────────
test("appointmentKey: PK is TEAM#<id>#APPT, SK is <leadId>#<startISO>", () => {
  assert.deepEqual(appointmentKey({ teamId: "t1", leadId: "LEAD#+15551234567", startISO: START }), {
    PK: "TEAM#t1#APPT",
    SK: `LEAD#+15551234567#${START}`,
  });
});

test("appointmentKey: deterministic for the same lead/time — the idempotency basis", () => {
  const a = appointmentKey({ teamId: "t1", leadId: "LEAD#+15551234567", startISO: START });
  const b = appointmentKey({ teamId: "t1", leadId: "LEAD#+15551234567", startISO: "2026-07-08T15:00:00Z" }); // same instant, different spelling
  assert.deepEqual(a, b);
});

test("appointmentKey: throws when the start time is unparseable or fields missing", () => {
  assert.throws(() => appointmentKey({ teamId: "t1", leadId: "L", startISO: "not a date" }));
  assert.throws(() => appointmentKey({ teamId: "", leadId: "L", startISO: START }));
});

test("APPT_PUT_CONDITION guards both key attributes (conditional put = idempotent writer)", () => {
  assert.equal(APPT_PUT_CONDITION, "attribute_not_exists(PK) AND attribute_not_exists(SK)");
});

// ── Item: stores lead, agent, time, and status (AC 1) ────────────────────────
test("buildAppointmentItem: full record with lead + agent linkage, time, status", () => {
  const item = buildAppointmentItem(args());
  assert.equal(item.PK, "TEAM#t1#APPT");
  assert.equal(item.SK, `LEAD#+15551234567#${START}`);
  assert.equal(item.team_id, "t1");
  assert.equal(item.lead_id, "LEAD#+15551234567");
  assert.equal(item.phone, "+15551234567");
  assert.equal(item.lead_name, "Jane Buyer");
  assert.equal(item.agent_id, "agent-1");
  assert.equal(item.agent_name, "Alex Agent");
  assert.equal(item.start, START);
  assert.equal(item.end, "2026-07-08T15:30:00.000Z");
  assert.equal(item.status, APPT_STATUS_CONFIRMED);
  assert.equal(item.source, "ai_sms");
  assert.equal(item.property_address, "123 Main St");
  assert.equal(item.created_at, new Date(NOW).toISOString());
  assert.equal(item.expires_at, Math.floor(NOW / 1000) + APPT_TTL_SECONDS); // 180d hot window (KAN-69)
});

test("buildAppointmentItem: missing end defaults to start + 30 min; missing agent → BROKER (solo tenant)", () => {
  const item = buildAppointmentItem(args({ endISO: null, agentId: undefined }));
  assert.equal(item.end, "2026-07-08T15:30:00.000Z");
  assert.equal(item.agent_id, "BROKER");
});

// ── Conversion / outcome event (AC 3) ────────────────────────────────────────
test("buildConversionEvent: structured APPOINTMENT_BOOKED record", () => {
  const ev = buildConversionEvent(buildAppointmentItem(args()), NOW);
  assert.deepEqual(ev, {
    level: "INFO", event: "APPOINTMENT_BOOKED", conversion: true,
    teamId: "t1", lead_id: "LEAD#+15551234567", agent_id: "agent-1",
    start: START, ts: NOW,
  });
});

// ── Contract: the written item flows to crm_sync unchanged ──────────────────
test("toCrmAppointment output is accepted by crm_sync normalizeAppointment", () => {
  const crm = toCrmAppointment(buildAppointmentItem(args()), { name: "Jane Buyer" });
  const normalized = normalizeAppointment(crm);
  assert.ok(normalized, "normalizeAppointment must accept the payload");
  assert.equal(normalized.start, START);
  assert.equal(normalized.end, "2026-07-08T15:30:00.000Z");
  assert.equal(normalized.location, "123 Main St");
  assert.match(normalized.title, /Jane Buyer/);
});

test("toCrmAppointment: null for an item without a start", () => {
  assert.equal(toCrmAppointment({}), null);
});

// ── Contract: the dashboard appointments_booked tile counts these records ───
test("computeMetrics counts APPT items written by the new writer", () => {
  const appts = [
    buildAppointmentItem(args()),
    buildAppointmentItem(args({ startISO: "2026-07-09T16:00:00.000Z", endISO: null })),
  ];
  assert.equal(computeMetrics({ appts }).appointments_booked, 2);
});

// ── ISO normalization ────────────────────────────────────────────────────────
test("toStrictISO: parses strings + epoch ms, null on garbage/empty", () => {
  assert.equal(toStrictISO("2026-07-08T15:00:00Z"), START);
  assert.equal(toStrictISO(Date.UTC(2026, 6, 8, 15)), START);
  assert.equal(toStrictISO("tuesday-ish"), null);
  assert.equal(toStrictISO(""), null);
  assert.equal(toStrictISO(undefined), null);
});
