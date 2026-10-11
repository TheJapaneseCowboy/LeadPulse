import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isQuietHours, nextFlushAtISO, appendOptOutDisclosure,
  areaCodeOf, zonesForPhone, wallClockIn, zonedTimeToUtc, DEFAULT_ZONES,
  QUIET_START_HOUR, QUIET_END_HOUR,
} from "../lambda_src/ai/comms.mjs";
import { QUIET_START_HOUR as MISSED_CALL_QUIET_START, isQuietHours as missedCallIsQuietHours } from "../lambda_src/missed_call/comms.mjs";
import { AREA_TZ } from "../lambda_src/ai/area_tz.mjs";

const EAST = "+12125550123"; // area code 212 → America/New_York

// ── Area code → IANA zone resolution (replaces the 4-bucket offset heuristic) ─
test("areaCodeOf: NANP parsing for E.164, 11-digit and 10-digit input", () => {
  assert.equal(areaCodeOf("+12125550123"), "212");
  assert.equal(areaCodeOf("12125550123"), "212");
  assert.equal(areaCodeOf("(512) 555-0123"), "512");
  assert.equal(areaCodeOf("+448005551234"), null);
  assert.equal(areaCodeOf(""), null);
});
test("zonesForPhone: real zones per area code; split codes carry every candidate", () => {
  assert.deepEqual(zonesForPhone("+12125550123"), ["America/New_York"]);
  assert.deepEqual(zonesForPhone("+15125550123"), ["America/Chicago"]);
  assert.deepEqual(zonesForPhone("+13035550123"), ["America/Denver"]);
  assert.deepEqual(zonesForPhone("+12135550123"), ["America/Los_Angeles"]);
  assert.deepEqual(zonesForPhone("+19075550123"), ["America/Anchorage"]);
  assert.deepEqual(zonesForPhone("+18085550123"), ["Pacific/Honolulu"]);
  assert.deepEqual(zonesForPhone("+14235550123"), ["America/New_York"]);         // Chattanooga: Eastern, not Central
  assert.deepEqual(zonesForPhone("+12085550123"), ["America/Boise", "America/Los_Angeles"]); // Idaho straddles
});
test("zonesForPhone: unknown / non-geographic / non-NANP fall back to Eastern", () => {
  assert.deepEqual(zonesForPhone("+18005551234"), DEFAULT_ZONES); // toll-free
  assert.deepEqual(zonesForPhone("+448005551234"), DEFAULT_ZONES);
  assert.deepEqual(zonesForPhone(""), DEFAULT_ZONES);
});
test("AREA_TZ: every entry is a non-empty array of IANA zone ids Intl accepts", () => {
  for (const [ac, zones] of Object.entries(AREA_TZ)) {
    assert.match(ac, /^[2-9]\d\d$/);
    assert.ok(Array.isArray(zones) && zones.length > 0, ac);
    for (const z of zones) assert.doesNotThrow(() => new Intl.DateTimeFormat("en-US", { timeZone: z }), `${ac}: ${z}`);
  }
});

// ── Intl wall-clock helpers (DST-correct without a tz database) ──────────────
test("wallClockIn / zonedTimeToUtc round-trip across the DST boundary", () => {
  const tz = "America/New_York";
  const w = wallClockIn(tz, Date.UTC(2026, 6, 15, 12, 0)); // 12:00Z in July = 08:00 EDT
  assert.deepEqual([w.year, w.month, w.day, w.hour, w.minute], [2026, 7, 15, 8, 0]);
  assert.equal(zonedTimeToUtc(tz, { year: 2026, month: 7, day: 15, hour: 8, minute: 5 }), Date.UTC(2026, 6, 15, 12, 5));  // EDT
  assert.equal(zonedTimeToUtc(tz, { year: 2026, month: 1, day: 15, hour: 8, minute: 5 }), Date.UTC(2026, 0, 15, 13, 5));  // EST
});

// Eastern: local = UTC - 5h (EST) or UTC - 4h (EDT).
// Eastern (-5): local = UTC - 5h.
test("isQuietHours: 2am local is quiet", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 7, 0, 0)), true);  // 02:00 ET
});
test("isQuietHours: 10am local is open", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 15, 0, 0)), false); // 10:00 ET
});
test("isQuietHours: 8am boundary open, 8pm boundary quiet (FL / OK / MD forbid texts after 8pm local)", () => {
  assert.equal(QUIET_START_HOUR, 20);
  assert.equal(QUIET_END_HOUR, 8);
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 13, 0, 0)), false); // 08:00 ET
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 16, 0, 59, 0)), false); // 19:59 ET → still open
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 16, 1, 0, 0)), true);   // 20:00 ET → quiet
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 16, 1, 30, 0)), true);  // 20:30 ET → quiet
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 16, 2, 0, 0)), true);   // 21:00 ET → still quiet
});
test("isQuietHours: 8pm cutoff holds under DST and in a split-zone code", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 6, 15, 23, 59, 0)), false); // 19:59 EDT
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 6, 16, 0, 0, 0)), true);    // 20:00 EDT
  const IDAHO = "+12085550123"; // Boise (MDT) + north Idaho (PDT)
  assert.equal(isQuietHours(IDAHO, Date.UTC(2026, 6, 16, 2, 0)), true);     // 20:00 MDT / 19:00 PDT → quiet in one zone
  assert.equal(isQuietHours(IDAHO, Date.UTC(2026, 6, 16, 1, 59)), false);   // 19:59 MDT / 18:59 PDT → open
});
test("nextFlushAtISO: a message deferred at 20:00 local still flushes at 08:05 next morning (flush time unchanged)", () => {
  // 20:00 ET on Jan 15 (= Jan 16 01:00 UTC) → flush Jan 16 08:05 ET = 13:05 UTC
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 0, 16, 1, 0, 0)), "2026-01-16T13:05:00.000Z");
});
test("missed_call/comms.mjs carries the same 8pm cutoff (drift guard in missed_call.test.mjs; behaviour checked here)", () => {
  assert.equal(MISSED_CALL_QUIET_START, 20);
  assert.equal(missedCallIsQuietHours(EAST, Date.UTC(2026, 0, 16, 1, 0, 0)), true);   // 20:00 ET
  assert.equal(missedCallIsQuietHours(EAST, Date.UTC(2026, 0, 16, 0, 59, 0)), false); // 19:59 ET
});

test("isQuietHours: honours DST — 12:00Z in July is 08:00 EDT (open), 11:59Z is quiet", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 6, 15, 12, 0, 0)), false);
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 6, 15, 11, 59, 0)), true);
  // the old fixed -5 offset would have called 12:00Z "07:00" and deferred it
});
test("isQuietHours: split area code is quiet if quiet in ANY candidate zone", () => {
  const IDAHO = "+12085550123"; // Boise (MDT) + north Idaho (PDT) in July
  assert.equal(isQuietHours(IDAHO, Date.UTC(2026, 6, 15, 14, 30)), true);  // 08:30 MDT but 07:30 PDT → quiet
  assert.equal(isQuietHours(IDAHO, Date.UTC(2026, 6, 15, 15, 30)), false); // 09:30 MDT / 08:30 PDT → open
  assert.equal(isQuietHours(IDAHO, Date.UTC(2026, 6, 16, 3, 30)), true);   // 21:30 MDT → quiet even though 20:30 PDT
});
test("isQuietHours: Hawaii and Alaska resolve to their own zones", () => {
  assert.equal(isQuietHours("+18085550123", Date.UTC(2026, 6, 15, 18, 0)), false); // 08:00 HST
  assert.equal(isQuietHours("+18085550123", Date.UTC(2026, 6, 15, 17, 59)), true);
  assert.equal(isQuietHours("+19075550123", Date.UTC(2026, 6, 15, 16, 0)), false); // 08:00 AKDT
});

test("nextFlushAtISO: pre-dawn → today 08:05 local", () => {
  // 02:00 ET on Jan 15 → flush Jan 15 08:05 ET = 13:05 UTC
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 0, 15, 7, 0, 0)), "2026-01-15T13:05:00.000Z");
});
test("nextFlushAtISO: evening → next morning 08:05 local", () => {
  // 23:00 ET on Jan 15 (= Jan 16 04:00 UTC) → flush Jan 16 08:05 ET = 13:05 UTC
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 0, 16, 4, 0, 0)), "2026-01-16T13:05:00.000Z");
});
test("nextFlushAtISO: DST-correct — July flush is 08:05 EDT = 12:05Z", () => {
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 6, 15, 6, 0, 0)), "2026-07-15T12:05:00.000Z");
});
test("nextFlushAtISO: split area code flushes at the LATEST candidate 08:05", () => {
  // Idaho: 08:05 MDT = 14:05Z, 08:05 PDT = 15:05Z → 15:05Z wins
  assert.equal(nextFlushAtISO("+12085550123", Date.UTC(2026, 6, 15, 10, 0, 0)), "2026-07-15T15:05:00.000Z");
});
test("nextFlushAtISO: rolls over month/year boundaries", () => {
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2027, 0, 1, 3, 0, 0)), "2027-01-01T13:05:00.000Z"); // 22:00 EST Dec 31 → Jan 1
});

// ── Drift guards: per-directory copies must stay byte-identical ─────────────
test("area_tz.mjs: ai and missed_call copies are byte-identical", () => {
  const a = readFileSync(new URL("../lambda_src/ai/area_tz.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/missed_call/area_tz.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});

// ── appendOptOutDisclosure (first-message compliance) ────────────────────────
test("appendOptOutDisclosure: adds brokerage + STOP + rates", () => {
  const out = appendOptOutDisclosure("Hi, this is Sarah!", "Acme Realty");
  assert.match(out, /Acme Realty/);
  assert.match(out, /Reply STOP to opt out/i);
  assert.match(out, /Msg & data rates may apply/i);
});
test("appendOptOutDisclosure: no-op when already has STOP, or empty", () => {
  assert.equal(appendOptOutDisclosure("Text with Reply STOP here", "X"), "Text with Reply STOP here");
  assert.equal(appendOptOutDisclosure("", "X"), "");
  assert.equal(appendOptOutDisclosure(null, "X"), null);
});
test("appendOptOutDisclosure: still discloses STOP without a brokerage name", () => {
  const out = appendOptOutDisclosure("Hello", null);
  assert.match(out, /Reply STOP to opt out/i);
});

test("comms.mjs: ai and missed_call copies are byte-identical", () => {
  const a = readFileSync(new URL("../lambda_src/ai/comms.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/missed_call/comms.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
test("no Lambda source still hardcodes the old 9pm cutoff", () => {
  for (const rel of ["../lambda_src/ai/comms.mjs", "../lambda_src/missed_call/comms.mjs", "../lambda_src/nurture/index.mjs", "../lambda_src/ai/index.mjs"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /9 ?pm/i, rel);
    assert.doesNotMatch(src, />= ?21\b/, rel);
  }
});
