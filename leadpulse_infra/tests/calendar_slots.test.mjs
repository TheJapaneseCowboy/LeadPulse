import { test } from "node:test";
import assert from "node:assert/strict";
import { generateCandidateSlots, weekdayInTz, DURATIONS_MIN } from "../lambda_src/calendar/availability/slots.mjs";

const TZ = "America/New_York";
// Working hours per the agent config: Monday off, Tue–Sun 09:00–18:30.
const WH = {
  0: { open: "09:00", close: "18:30" }, // Sun
  1: null,                               // Mon off
  2: { open: "09:00", close: "18:30" }, // Tue
  3: { open: "09:00", close: "18:30" },
  4: { open: "09:00", close: "18:30" },
  5: { open: "09:00", close: "18:30" },
  6: { open: "09:00", close: "18:30" }, // Sat
};

// Jan 6 2026 is a Tuesday. 05:00 UTC = 00:00 ET (start of that local day).
const TUE_MIDNIGHT_ET = Date.UTC(2026, 0, 6, 5, 0, 0);
const MON_MIDNIGHT_ET = Date.UTC(2026, 0, 5, 5, 0, 0);

test("durations map", () => {
  assert.deepEqual(DURATIONS_MIN, { phone: 15, consult: 30, showing: 45 });
});

test("weekdayInTz: Jan 6 2026 is Tuesday in ET", () => {
  assert.equal(weekdayInTz(TUE_MIDNIGHT_ET, TZ), 2);
});

test("slots start at 09:00 local (=14:00 UTC in EST) and cap at maxSlots", () => {
  const slots = generateCandidateSlots({
    workingHours: WH, tz: TZ, durationMin: 30, bufferMin: 0, busy: [],
    fromMs: TUE_MIDNIGHT_ET, days: 1, granularityMin: 30, maxSlots: 6,
  });
  assert.equal(slots.length, 6);
  assert.equal(slots[0].startISO, "2026-01-06T14:00:00.000Z"); // 09:00 ET
  assert.equal(slots[1].startISO, "2026-01-06T14:30:00.000Z"); // 09:30 ET
});

test("Monday is closed → no slots", () => {
  const slots = generateCandidateSlots({
    workingHours: WH, tz: TZ, durationMin: 30, busy: [],
    fromMs: MON_MIDNIGHT_ET, days: 1, granularityMin: 30, maxSlots: 6,
  });
  assert.equal(slots.length, 0);
});

test("busy block + buffer removes overlapping slots", () => {
  // Busy 09:00–10:00 ET (14:00–15:00 UTC), 15-min buffer → padded 13:45–15:15 UTC.
  const busy = [{ start: Date.UTC(2026, 0, 6, 14, 0, 0), end: Date.UTC(2026, 0, 6, 15, 0, 0) }];
  const slots = generateCandidateSlots({
    workingHours: WH, tz: TZ, durationMin: 30, bufferMin: 15, busy,
    fromMs: TUE_MIDNIGHT_ET, days: 1, granularityMin: 30, maxSlots: 6,
  });
  // 09:00, 09:30, 10:00 ET are blocked; first free is 10:30 ET = 15:30 UTC.
  assert.equal(slots[0].startISO, "2026-01-06T15:30:00.000Z");
});

test("no slots in the past (fromMs mid-day)", () => {
  // Start scanning at 12:00 ET (17:00 UTC) → first slot must be >= then.
  const noon = Date.UTC(2026, 0, 6, 17, 0, 0);
  const slots = generateCandidateSlots({
    workingHours: WH, tz: TZ, durationMin: 30, busy: [],
    fromMs: noon, days: 1, granularityMin: 30, maxSlots: 3,
  });
  assert.ok(slots[0].startMs >= noon);
  assert.equal(slots[0].startISO, "2026-01-06T17:00:00.000Z"); // 12:00 ET
});
