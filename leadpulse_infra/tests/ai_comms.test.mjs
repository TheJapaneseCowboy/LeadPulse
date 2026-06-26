import { test } from "node:test";
import assert from "node:assert/strict";
import { isQuietHours, nextFlushAtISO, areaOffsetHours, appendOptOutDisclosure } from "../lambda_src/ai/comms.mjs";

const EAST = "+12125550123"; // area code 212 → offset -5 (Eastern)

test("areaOffsetHours: derived from area code", () => {
  assert.equal(areaOffsetHours("+12125550123"), -5);
  assert.equal(areaOffsetHours("+17025550123"), -7); // 702 → "7"
  assert.equal(areaOffsetHours("+18185550123"), -8); // 818 → "8"
  assert.equal(areaOffsetHours(""), -5);             // default Eastern
});

// Eastern (-5): local = UTC - 5h.
test("isQuietHours: 2am local is quiet", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 7, 0, 0)), true);  // 02:00 ET
});
test("isQuietHours: 10am local is open", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 15, 0, 0)), false); // 10:00 ET
});
test("isQuietHours: 8am boundary open, 9pm boundary quiet", () => {
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 15, 13, 0, 0)), false); // 08:00 ET
  assert.equal(isQuietHours(EAST, Date.UTC(2026, 0, 16, 2, 0, 0)), true);   // 21:00 ET
});

test("nextFlushAtISO: pre-dawn → today 08:05 local", () => {
  // 02:00 ET on Jan 15 → flush Jan 15 08:05 ET = 13:05 UTC
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 0, 15, 7, 0, 0)), "2026-01-15T13:05:00.000Z");
});
test("nextFlushAtISO: evening → next morning 08:05 local", () => {
  // 23:00 ET on Jan 15 (= Jan 16 04:00 UTC) → flush Jan 16 08:05 ET = 13:05 UTC
  assert.equal(nextFlushAtISO(EAST, Date.UTC(2026, 0, 16, 4, 0, 0)), "2026-01-16T13:05:00.000Z");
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
