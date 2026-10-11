import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAppointmentItem,
  SLOT_LOCK_CONDITION, slotLockKey, buildSlotLockItem,
  findReschedulableAppointments, buildCalendarEventBody,
  buildAgentBookingSms, buildAgentBookingEmail, bookingAgentPhone, bookingAgentEmail,
} from "../lambda_src/ai/appointment.mjs";
import {
  buildGoogleEventsUrl, buildGoogleEventUrl, buildSlotTakenText, buildSchedulingSection, formatSlotLabel,
} from "../lambda_src/ai/scheduling.mjs";

// KAN-18: calendar write-back, per-slot double-book guard, both-party
// notifications, reschedule. Pure helpers only (node builtins) so they run in
// the no-install CI test step.

const NOW   = Date.UTC(2026, 6, 7, 12, 0, 0);
const START = "2026-07-08T15:00:00.000Z";
const TZ    = "America/New_York";

// ── AC1: slot lock keyed on agent+time (NOT lead) prevents double-booking ────
test("slotLockKey: PK is TEAM#<id>#SLOT, SK is <agentId>#<startISO> (no leadId)", () => {
  assert.deepEqual(slotLockKey({ teamId: "t1", agentId: "BROKER", startISO: START }), {
    PK: "TEAM#t1#SLOT",
    SK: `BROKER#${START}`,
  });
});

test("slotLockKey: same agent+time collides regardless of which lead books it", () => {
  // Two different leads, same agent+time → identical lock key → only one wins.
  const a = slotLockKey({ teamId: "t1", agentId: "BROKER", startISO: START });
  const b = slotLockKey({ teamId: "t1", agentId: "BROKER", startISO: "2026-07-08T15:00:00Z" });
  assert.deepEqual(a, b);
});

test("slotLockKey: throws on missing fields / unparseable start", () => {
  assert.throws(() => slotLockKey({ teamId: "t1", agentId: "", startISO: START }));
  assert.throws(() => slotLockKey({ teamId: "t1", agentId: "BROKER", startISO: "nope" }));
});

test("buildSlotLockItem: carries keys + owning lead + confirmed status + TTL", () => {
  const it = buildSlotLockItem({ teamId: "t1", agentId: "BROKER", startISO: START, leadId: "LEAD#+1", nowMs: NOW });
  assert.equal(it.PK, "TEAM#t1#SLOT");
  assert.equal(it.SK, `BROKER#${START}`);
  assert.equal(it.lead_id, "LEAD#+1");
  assert.equal(it.status, "CONFIRMED");
  assert.equal(it.start, START);
  assert.equal(typeof it.expires_at, "number");
});

test("SLOT_LOCK_CONDITION guards both key attributes", () => {
  assert.equal(SLOT_LOCK_CONDITION, "attribute_not_exists(PK) AND attribute_not_exists(SK)");
});

// ── AC2: Google Calendar event body + endpoints ──────────────────────────────
test("buildCalendarEventBody: start/end carry dateTime + agent timeZone", () => {
  const ev = buildCalendarEventBody({ startISO: START, endISO: "2026-07-08T15:30:00.000Z", tz: TZ, leadName: "Jane", phone: "+15551234567", propertyAddress: "123 Main St" });
  assert.equal(ev.start.dateTime, START);
  assert.equal(ev.start.timeZone, TZ);
  assert.equal(ev.end.dateTime, "2026-07-08T15:30:00.000Z");
  assert.equal(ev.location, "123 Main St");
  assert.match(ev.summary, /Jane/);
  assert.match(ev.description, /\+15551234567/);
});

test("buildCalendarEventBody: missing end defaults to start + 30 min", () => {
  const ev = buildCalendarEventBody({ startISO: START, tz: "UTC" });
  assert.equal(ev.end.dateTime, "2026-07-08T15:30:00.000Z");
});

test("google events URLs encode the calendar id and event id", () => {
  assert.equal(buildGoogleEventsUrl("primary"), "https://www.googleapis.com/calendar/v3/calendars/primary/events");
  assert.equal(buildGoogleEventUrl("a@b.com", "evt 1"), "https://www.googleapis.com/calendar/v3/calendars/a%40b.com/events/evt%201");
});

test("buildAppointmentItem: gcal_event_id defaults null, settable", () => {
  const base = { teamId: "t1", leadId: "LEAD#+1", phone: "+1", startISO: START, agentId: "BROKER", nowMs: NOW };
  assert.equal(buildAppointmentItem(base).gcal_event_id, null);
  assert.equal(buildAppointmentItem({ ...base, gcalEventId: "evt123" }).gcal_event_id, "evt123");
});

// ── AC3: agent booking-notification copy ─────────────────────────────────────
test("buildAgentBookingSms: booked vs rescheduled wording, lead + time + property", () => {
  const booked = buildAgentBookingSms({ leadName: "Jane", phone: "+1", whenLabel: "Wed, Jul 8, 11:00 AM", propertyAddress: "123 Main St" });
  assert.match(booked, /New appointment booked/);
  assert.match(booked, /Jane/);
  assert.match(booked, /Wed, Jul 8, 11:00 AM/);
  assert.match(booked, /123 Main St/);
  assert.match(buildAgentBookingSms({ phone: "+1", whenLabel: "x", rescheduled: true }), /rescheduled/i);
});

test("buildAgentBookingEmail: subject + text + html reflect booked/rescheduled", () => {
  const mail = buildAgentBookingEmail({ leadName: "Jane", phone: "+1", whenLabel: "Wed, Jul 8, 11:00 AM", propertyAddress: "123 Main St" });
  assert.match(mail.subject, /booked: Jane/);
  assert.match(mail.text, /When: Wed, Jul 8, 11:00 AM/);
  assert.match(mail.html, /<b>Lead:<\/b> Jane/);
  assert.match(buildAgentBookingEmail({ phone: "+1", whenLabel: "x", rescheduled: true }).subject, /rescheduled/);
});

test("email never claims a calendar write that didn't happen (KAN-18 review fix)", () => {
  const withCal = buildAgentBookingEmail({ phone: "+1", whenLabel: "x", calendarAdded: true });
  assert.match(withCal.text, /has been added to your connected Google Calendar/);
  const noCal = buildAgentBookingEmail({ phone: "+1", whenLabel: "x", calendarAdded: false });
  assert.doesNotMatch(noCal.text, /has been added/);
  assert.match(noCal.text, /Connect your Google Calendar/);
  assert.doesNotMatch(buildAgentBookingEmail({ phone: "+1", whenLabel: "x" }).text, /has been added/); // default: fail closed
});

test("email links Privacy + Terms in text and html (KAN-74, SES message-quality)", () => {
  const mail = buildAgentBookingEmail({ phone: "+1", whenLabel: "x" });
  for (const body of [mail.text, mail.html]) {
    assert.match(body, /appointmentturn\.com\/subpages\/legal\.html#privacy/);
    assert.match(body, /appointmentturn\.com\/subpages\/legal\.html#terms/);
  }
});

// ── AC4: reschedule detection ────────────────────────────────────────────────
test("findReschedulableAppointments: prior CONFIRMED time for the same lead, excluding the just-booked + CANCELLED", () => {
  const items = [
    { lead_id: "LEAD#+1", status: "CONFIRMED", start: "2026-07-09T14:00:00.000Z", PK: "TEAM#t1#APPT", SK: "LEAD#+1#2026-07-09T14:00:00.000Z" }, // prior → cancel
    { lead_id: "LEAD#+1", status: "CONFIRMED", start: START, PK: "TEAM#t1#APPT", SK: `LEAD#+1#${START}` }, // the just-booked → keep
    { lead_id: "LEAD#+1", status: "CANCELLED", start: "2026-07-01T14:00:00.000Z" }, // already cancelled → ignore
    { lead_id: "LEAD#+9", status: "CONFIRMED", start: "2026-07-09T14:00:00.000Z" }, // other lead → ignore
  ];
  const out = findReschedulableAppointments(items, { leadId: "LEAD#+1", keepStartISO: START });
  assert.equal(out.length, 1);
  assert.equal(out[0].start, "2026-07-09T14:00:00.000Z");
});

test("findReschedulableAppointments: empty when the lead has no other active appointment", () => {
  const items = [{ lead_id: "LEAD#+1", status: "CONFIRMED", start: START }];
  assert.deepEqual(findReschedulableAppointments(items, { leadId: "LEAD#+1", keepStartISO: START }), []);
});

// ── AC1: slot-taken re-offer copy + reschedule prompt guidance ───────────────
test("buildSlotTakenText: apologizes and re-offers up to two alternatives", () => {
  const slots = [
    { startMs: Date.UTC(2026, 6, 8, 15, 0), startISO: START },
    { startMs: Date.UTC(2026, 6, 8, 16, 0), startISO: "2026-07-08T16:00:00.000Z" },
  ];
  const t = buildSlotTakenText(slots, TZ);
  assert.match(t, /just taken/);
  assert.match(t, new RegExp(formatSlotLabel(slots[0].startMs, TZ).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("buildSchedulingSection: instructs reschedule via SLOT_CONFIRMED for the new time", () => {
  const s = buildSchedulingSection([{ startMs: Date.UTC(2026, 6, 8, 15, 0), startISO: START, endISO: "2026-07-08T15:30:00.000Z" }], TZ);
  assert.match(s, /reschedule/i);
});

// ── AC3: which number/address gets the booking notification ─────────────────
// Roster rows (dashboard/roster.mjs) store `phone_number`, not `phone`; the
// old call site read `schedAgent.phone`, so every roster agent's booking SMS
// silently fell through to the broker.
const TEAM = { team_id: "t1", broker_phone: "+15550001111", broker_email: "broker@example.com" };

test("bookingAgentPhone: roster phone_number wins over phone and broker_phone", () => {
  assert.equal(bookingAgentPhone({ phone_number: "+15552223333", phone: "+15554445555" }, TEAM), "+15552223333");
  assert.equal(bookingAgentPhone({ phone_number: "+15552223333" }, TEAM), "+15552223333");
});

test("bookingAgentPhone: only legacy phone present → that phone", () => {
  assert.equal(bookingAgentPhone({ phone: "+15554445555" }, TEAM), "+15554445555");
});

test("bookingAgentPhone: neither on the agent → team broker_phone (incl. no agent at all)", () => {
  assert.equal(bookingAgentPhone({ name: "No Phone" }, TEAM), "+15550001111");
  assert.equal(bookingAgentPhone(null, TEAM), "+15550001111");
  assert.equal(bookingAgentPhone(undefined, TEAM), "+15550001111");
});

test("bookingAgentPhone: empty-string roster fields (roster writes \"\" for unset) fall through", () => {
  assert.equal(bookingAgentPhone({ phone_number: "", phone: "" }, TEAM), "+15550001111");
  assert.equal(bookingAgentPhone({ phone_number: "   " }, TEAM), "+15550001111");
  assert.equal(bookingAgentPhone({ phone_number: "", phone: "+15554445555" }, TEAM), "+15554445555");
});

test("bookingAgentPhone: all missing → null (notify path skips SMS, never throws)", () => {
  assert.equal(bookingAgentPhone({}, {}), null);
  assert.equal(bookingAgentPhone(null, null), null);
  assert.equal(bookingAgentPhone(undefined, undefined), null);
  assert.equal(bookingAgentPhone({ phone_number: "" }, { broker_phone: "" }), null);
  assert.equal(bookingAgentPhone({ phone_number: 5552223333 }, {}), null, "non-string phone is not dialable");
});

test("bookingAgentPhone: trims surrounding whitespace", () => {
  assert.equal(bookingAgentPhone({ phone_number: " +15552223333 " }, TEAM), "+15552223333");
});

test("bookingAgentEmail: roster email → broker_email → null, empty strings fall through", () => {
  assert.equal(bookingAgentEmail({ email: "agent@example.com" }, TEAM), "agent@example.com");
  assert.equal(bookingAgentEmail({ email: "" }, TEAM), "broker@example.com");
  assert.equal(bookingAgentEmail(null, TEAM), "broker@example.com");
  assert.equal(bookingAgentEmail({}, {}), null);
  assert.equal(bookingAgentEmail(undefined, undefined), null);
  assert.equal(bookingAgentEmail({ email: "" }, { broker_email: "" }), null);
});
