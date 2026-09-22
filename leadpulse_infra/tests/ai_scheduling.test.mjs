import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SLOT_MARKER, MIN_NOTICE_MS, MAX_HORIZON_MS, DEFAULT_WORKING_HOURS,
  chooseSchedulingAgent, formatSlotLabel, buildSchedulingSection,
  parseSlotConfirmation, stripSlotConfirmation, validateConfirmedSlot,
  busyFromAppointments, buildFreeBusyBody, parseBusyIntervals,
  isGoogleTokenExpired, buildGoogleRefreshForm,
  hasBookingLink, stripBookingLinks, buildSlotFallbackText,
  shouldReplaceConfirmationText,
} from "../lambda_src/ai/scheduling.mjs";
import { generateCandidateSlots } from "../lambda_src/ai/slots.mjs";
import { filterOutput } from "../lambda_src/ai/filter.mjs";

// KAN-33: the AI offers concrete times, confirms one via SLOT_CONFIRMED, and
// never uses a booking link as the primary path.

const TZ = "America/New_York";
const NOW = Date.UTC(2026, 0, 6, 12, 0, 0); // Tue Jan 6 2026, 07:00 ET
const SLOTS = [
  { startMs: Date.UTC(2026, 0, 6, 14, 0), endMs: Date.UTC(2026, 0, 6, 14, 30), startISO: "2026-01-06T14:00:00.000Z", endISO: "2026-01-06T14:30:00.000Z" },
  { startMs: Date.UTC(2026, 0, 6, 15, 0), endMs: Date.UTC(2026, 0, 6, 15, 30), startISO: "2026-01-06T15:00:00.000Z", endISO: "2026-01-06T15:30:00.000Z" },
];

// ── Drift guard: ai/ carries a byte-identical copy of the slot generator ─────
// Lambdas are zipped per-directory (same precedent as founders.mjs) — a
// drifted copy is a silent split-brain, so fail the build.
test("ai/slots.mjs and calendar/availability/slots.mjs are identical", () => {
  const a = readFileSync(new URL("../lambda_src/ai/slots.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/calendar/availability/slots.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});

// ── Prompt section ────────────────────────────────────────────────────────────
test("buildSchedulingSection lists every slot ISO + label and the SLOT_CONFIRMED contract", () => {
  const s = buildSchedulingSection(SLOTS, TZ);
  for (const slot of SLOTS) assert.ok(s.includes(slot.startISO), `missing ${slot.startISO}`);
  assert.ok(s.includes(formatSlotLabel(SLOTS[0].startMs, TZ)));
  assert.ok(s.includes("SLOT_CONFIRMED"));
  assert.match(s, /NEVER send a booking, calendar, or scheduling link/);
  assert.match(s, /not in AVAILABLE_SLOTS/); // never invents times
});

test("buildSchedulingSection with no slots: gather a preference, no SLOT_CONFIRMED, still no links", () => {
  const s = buildSchedulingSection([], TZ);
  assert.match(s, /NEVER send a booking, calendar, or scheduling link/);
  assert.match(s, /do not output SLOT_CONFIRMED/);
  assert.ok(!s.includes("AVAILABLE_SLOTS ("));
});

test("formatSlotLabel renders in the agent timezone", () => {
  // 14:00 UTC on Jan 6 = 9:00 AM ET.
  assert.match(formatSlotLabel(SLOTS[0].startMs, TZ), /9:00\sAM/);
});

// ── Marker parse / strip ─────────────────────────────────────────────────────
const REPLY = 'Perfect, you\'re all set for Tuesday at 9:00 AM!\nSLOT_CONFIRMED: {"start":"2026-01-06T14:00:00.000Z","end":"2026-01-06T14:30:00.000Z"}';

test("parseSlotConfirmation extracts normalized ISO times + the raw marker", () => {
  const c = parseSlotConfirmation(REPLY);
  assert.equal(c.startISO, "2026-01-06T14:00:00.000Z");
  assert.equal(c.endISO, "2026-01-06T14:30:00.000Z");
  assert.ok(c.raw.startsWith(SLOT_MARKER));
});

test("parseSlotConfirmation: null on absent marker, bad JSON, or unparseable start", () => {
  assert.equal(parseSlotConfirmation("See you then!"), null);
  assert.equal(parseSlotConfirmation("SLOT_CONFIRMED: {not json"), null);
  assert.equal(parseSlotConfirmation('SLOT_CONFIRMED: {"start":"whenever"}'), null);
});

test("stripSlotConfirmation removes the whole marker line; marker-free text is untouched byte-for-byte", () => {
  const stripped = stripSlotConfirmation(REPLY);
  assert.equal(stripped, "Perfect, you're all set for Tuesday at 9:00 AM!");
  const plain = "Hi there!\nHow about Tuesday?";
  assert.equal(stripSlotConfirmation(plain), plain); // identical input to the output filter
});

test("stripped confirmation passes the existing output filter unchanged", () => {
  const out = filterOutput(stripSlotConfirmation(REPLY), "t1");
  assert.equal(out.ok, true);
  assert.equal(out.text, "Perfect, you're all set for Tuesday at 9:00 AM!");
});

// ── Confirmation validation (server-side "never invents times") ─────────────
test("validateConfirmedSlot: accepts an offered slot, carries its end time", () => {
  const r = validateConfirmedSlot({ startISO: SLOTS[1].startISO, endISO: null }, { nowMs: NOW, slots: SLOTS });
  assert.deepEqual(r, { ok: true, reason: "match", startISO: SLOTS[1].startISO, endISO: SLOTS[1].endISO });
});

test("validateConfirmedSlot: rejects a time not in the offered list", () => {
  const r = validateConfirmedSlot({ startISO: "2026-01-06T22:00:00.000Z" }, { nowMs: NOW, slots: SLOTS });
  assert.deepEqual(r, { ok: false, reason: "not_offered" });
});

test("validateConfirmedSlot: rejects past times and unparseable confirmations", () => {
  assert.equal(validateConfirmedSlot({ startISO: "2026-01-06T10:00:00.000Z" }, { nowMs: NOW, slots: SLOTS }).reason, "in_past");
  assert.equal(validateConfirmedSlot(null, { nowMs: NOW, slots: SLOTS }).reason, "unparseable");
});

test("validateConfirmedSlot: degraded mode (no candidates) accepts future in-horizon, rejects beyond", () => {
  const ok = validateConfirmedSlot({ startISO: "2026-01-08T15:00:00.000Z", endISO: null }, { nowMs: NOW, slots: [] });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, "no_candidates");
  assert.equal(ok.endISO, "2026-01-08T15:30:00.000Z"); // default 30-min meeting
  const far = new Date(NOW + MAX_HORIZON_MS + 86_400_000).toISOString();
  assert.equal(validateConfirmedSlot({ startISO: far }, { nowMs: NOW, slots: [] }).reason, "beyond_horizon");
});

// ── Busy intervals ───────────────────────────────────────────────────────────
test("busyFromAppointments: APPT rows → sorted busy intervals; cancelled + garbage skipped", () => {
  const busy = busyFromAppointments([
    { start: "2026-01-06T15:00:00.000Z", end: "2026-01-06T15:30:00.000Z" },
    { start: "2026-01-06T14:00:00.000Z" },                                        // no end → +30 min
    { start: "2026-01-06T18:00:00.000Z", end: "2026-01-06T19:00:00.000Z", status: "CANCELLED" },
    { start: "not a date" },
  ]);
  assert.deepEqual(busy, [
    { start: Date.UTC(2026, 0, 6, 14, 0), end: Date.UTC(2026, 0, 6, 14, 30) },
    { start: Date.UTC(2026, 0, 6, 15, 0), end: Date.UTC(2026, 0, 6, 15, 30) },
  ]);
});

test("busy appointments block the matching generated slots (end-to-end with the generator)", () => {
  const wh = { ...{ 0: null, 1: null, 3: null, 4: null, 5: null, 6: null }, 2: { open: "09:00", close: "11:00" } }; // Tue only
  const busy = busyFromAppointments([{ start: "2026-01-06T14:00:00.000Z", end: "2026-01-06T14:30:00.000Z" }]); // 9:00–9:30 ET
  const slots = generateCandidateSlots({
    workingHours: wh, tz: TZ, durationMin: 30, bufferMin: 0, busy,
    fromMs: Date.UTC(2026, 0, 6, 5, 0, 0), days: 1, granularityMin: 30, maxSlots: 6,
  });
  assert.ok(!slots.some((s) => s.startISO === "2026-01-06T14:00:00.000Z"), "booked slot must not be re-offered");
  assert.equal(slots[0].startISO, "2026-01-06T14:30:00.000Z");
});

// ── Google freeBusy plumbing ─────────────────────────────────────────────────
test("buildFreeBusyBody covers [from, from+days] for the agent calendar", () => {
  const body = buildFreeBusyBody({ fromMs: NOW, days: 7, calendarId: "primary" });
  assert.deepEqual(body, {
    timeMin: new Date(NOW).toISOString(),
    timeMax: new Date(NOW + 7 * 86_400_000).toISOString(),
    timeZone: "UTC",
    items: [{ id: "primary" }],
  });
});

test("parseBusyIntervals flattens calendars and drops malformed entries", () => {
  const busy = parseBusyIntervals({
    calendars: {
      primary: { busy: [{ start: "2026-01-06T15:00:00Z", end: "2026-01-06T16:00:00Z" }, { start: "bad", end: "worse" }] },
      other:   { busy: [{ start: "2026-01-06T13:00:00Z", end: "2026-01-06T13:30:00Z" }] },
    },
  });
  assert.deepEqual(busy, [
    { start: Date.UTC(2026, 0, 6, 13, 0), end: Date.UTC(2026, 0, 6, 13, 30) },
    { start: Date.UTC(2026, 0, 6, 15, 0), end: Date.UTC(2026, 0, 6, 16, 0) },
  ]);
  assert.deepEqual(parseBusyIntervals({}), []);
});

test("isGoogleTokenExpired: buffer honored, unknown expiry treated as valid", () => {
  assert.equal(isGoogleTokenExpired({ expires_at: 1000 }, 1000 - 121), false);
  assert.equal(isGoogleTokenExpired({ expires_at: 1000 }, 1000 - 120), true);
  assert.equal(isGoogleTokenExpired({}, 999_999), false);
});

test("buildGoogleRefreshForm matches the oauth lambda's refresh grant shape", () => {
  const form = buildGoogleRefreshForm({ refreshToken: "r1", clientId: "c1", clientSecret: "s1" });
  assert.equal(form, "refresh_token=r1&client_id=c1&client_secret=s1&grant_type=refresh_token");
});

// ── Agent selection ──────────────────────────────────────────────────────────
test("chooseSchedulingAgent prefers calendar-connected ACTIVE agents, SK order; null for empty roster", () => {
  const plain = { SK: "AGENT#a", status: "ACTIVE" };
  const gcal  = { SK: "AGENT#b", status: "ACTIVE", gcal_credentials: { access_token: "tok" } };
  const off   = { SK: "AGENT#0", status: "INACTIVE", gcal_credentials: { access_token: "tok" } };
  assert.equal(chooseSchedulingAgent([plain, gcal, off]), gcal);
  assert.equal(chooseSchedulingAgent([plain, off]), plain);
  assert.equal(chooseSchedulingAgent([off]), null);
  assert.equal(chooseSchedulingAgent([]), null);
});

// ── Booking-link suppression (AC: never the primary path) ────────────────────
test("hasBookingLink flags scheduler URLs and 'booking link' phrasing", () => {
  assert.equal(hasBookingLink("Grab a time here: https://calendly.com/agent/30min"), true);
  assert.equal(hasBookingLink("Use my booking link to pick a slot"), true);
  assert.equal(hasBookingLink("Would Tue at 9:00 AM or 10:00 AM work?"), false);
});

test("stripBookingLinks removes the link, buildSlotFallbackText proposes concrete slots instead", () => {
  assert.equal(stripBookingLinks("Book here: https://calendly.com/agent/30min"), "Book here:");
  const fallback = buildSlotFallbackText(SLOTS, TZ);
  assert.match(fallback, /9:00\sAM/);
  assert.match(fallback, /10:00\sAM/);
  assert.match(buildSlotFallbackText([], TZ), /day and time/);
});

// ── Defaults ─────────────────────────────────────────────────────────────────
test("defaults: Sunday closed, weekdays open; 2-hour minimum notice", () => {
  assert.equal(DEFAULT_WORKING_HOURS[0], null);
  assert.deepEqual(DEFAULT_WORKING_HOURS[1], { open: "09:00", close: "18:00" });
  assert.equal(MIN_NOTICE_MS, 7_200_000);
});

// ── AC1 extended: never confirm a slot that was not booked ──────────────────
test("shouldReplaceConfirmationText: rejected / slot_taken / error outcomes replace the model text", () => {
  const c = { startISO: "2026-07-08T15:00:00.000Z" };
  for (const outcome of ["rejected", "slot_taken", "error", "none"]) {
    assert.equal(shouldReplaceConfirmationText({ confirmation: c, filteredOk: true, outcome }), true, outcome);
  }
});
test("shouldReplaceConfirmationText: booked and duplicate (SQS replay) keep the confirmation", () => {
  const c = { startISO: "2026-07-08T15:00:00.000Z" };
  assert.equal(shouldReplaceConfirmationText({ confirmation: c, filteredOk: true, outcome: "booked" }), false);
  assert.equal(shouldReplaceConfirmationText({ confirmation: c, filteredOk: true, outcome: "duplicate" }), false);
});
test("shouldReplaceConfirmationText: no confirmation marker or blocked output → untouched", () => {
  assert.equal(shouldReplaceConfirmationText({ confirmation: null, filteredOk: true, outcome: "none" }), false);
  assert.equal(shouldReplaceConfirmationText({ confirmation: { startISO: "x" }, filteredOk: false, outcome: "rejected" }), false);
});
