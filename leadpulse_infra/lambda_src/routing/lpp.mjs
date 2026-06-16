/**
 * Pure LPP helpers — no external dependencies (node builtins only), so they are
 * unit-testable in CI without npm install, AND bundled into the routing zip.
 */

// D-5: weekly score decay. Drift `score` toward the 5.0 baseline by `rate` (5%)
// of the remaining gap, rounded to 2 decimals. Non-numbers default to baseline.
export function decayScore(score, baseline = 5.0, rate = 0.05) {
  const s = typeof score === "number" && Number.isFinite(score) ? score : baseline;
  return Math.round((s + (baseline - s) * rate) * 100) / 100;
}

// D-3: the canonical lead id is deterministic from the phone, so every stage
// (ingest → ai → routing → escalation → dashboard claim) derives the SAME key.
export function leadIdFor(phone) {
  return `LEAD#${phone}`;
}
