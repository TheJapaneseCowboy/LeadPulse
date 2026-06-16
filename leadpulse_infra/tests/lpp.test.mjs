import { test } from "node:test";
import assert from "node:assert/strict";
import { decayScore, leadIdFor } from "../lambda_src/routing/lpp.mjs";

// ── D-5: weekly LPP decay math ───────────────────────────────────────────────
test("decayScore: 5.0 baseline is a fixed point", () => {
  assert.equal(decayScore(5.0), 5.0);
});

test("decayScore: drifts a low score UP toward 5.0 by 5% of the gap", () => {
  // gap = 5 - 3 = 2; 5% = 0.10; 3 + 0.10 = 3.10
  assert.equal(decayScore(3.0), 3.1);
});

test("decayScore: drifts a high score DOWN toward 5.0", () => {
  // gap = 5 - 8 = -3; 5% = -0.15; 8 - 0.15 = 7.85
  assert.equal(decayScore(8.0), 7.85);
});

test("decayScore: rounds to two decimals", () => {
  // 4.27 + (5 - 4.27)*0.05 = 4.3065 → 4.31
  assert.equal(decayScore(4.27), 4.31);
});

test("decayScore: never overshoots the baseline", () => {
  for (const s of [0, 1.5, 3.33, 4.9, 5, 5.1, 7, 10]) {
    const n = decayScore(s);
    if (s <= 5) assert.ok(n >= s && n <= 5, `${s}→${n} should stay in [s,5]`);
    else        assert.ok(n <= s && n >= 5, `${s}→${n} should stay in [5,s]`);
  }
});

test("decayScore: non-numbers default to the baseline", () => {
  assert.equal(decayScore(undefined), 5.0);
  assert.equal(decayScore(null), 5.0);
  assert.equal(decayScore(NaN), 5.0);
  assert.equal(decayScore("4"), 5.0);
});

// ── D-3: canonical lead id ───────────────────────────────────────────────────
test("leadIdFor: deterministic canonical id from phone", () => {
  assert.equal(leadIdFor("+15551234567"), "LEAD#+15551234567");
  assert.equal(leadIdFor("+15551234567"), leadIdFor("+15551234567"));
});
