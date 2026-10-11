/**
 * Pure CLAIMED-resolution scoring for the escalation Lambda — node builtins
 * only, so it unit-tests in CI (tests/escalation_solo.test.mjs) and bundles
 * into the escalation zip beside index.mjs (pattern: ./solo.mjs).
 *
 * Why this exists: `call_logged_at` on the LEAD row is written ONLY by the dev
 * simulator (simulator/index.mjs, simulator/backfill.mjs). No product path
 * logs a call for a real tenant, so the old handler — which penalised every
 * claim without a call log inside the 5-minute window as a GHOST_SNATCH (−3)
 * — scored every real claim −3 and pushed the agent below the 4.0 routing
 * floor (routing/handoff.mjs eligibleAgents) after a single claim.
 *
 * Decision (same code in dev and prod — only METADATA.simulated differs):
 *   call logged within the window            → CLAIM_SUCCESS   +1  (any tenant)
 *   no / late call log, simulated tenant     → GHOST_SNATCH    −3  (unchanged)
 *   no / late call log, real tenant          → CLAIM_UNVERIFIED 0  (no LPP write)
 */

/** A call must be logged within this long after the claim to count. */
export const GHOST_WINDOW_MS = 5 * 60 * 1000;

function toMs(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * @param {object} o
 * @param {number|undefined} o.claimedAt    LEAD.claimed_at (epoch ms)
 * @param {number|undefined} o.callLoggedAt LEAD.call_logged_at (epoch ms) — simulator-only today
 * @param {boolean}          o.simulated    TEAM METADATA.simulated === true
 * @returns {{ event: "CLAIM_SUCCESS"|"GHOST_SNATCH"|"CLAIM_UNVERIFIED", delta: 1|-3|0, level: "INFO"|"WARN" }}
 */
export function claimOutcome({ claimedAt, callLoggedAt, simulated } = {}) {
  const claimed = toMs(claimedAt);
  const logged  = toMs(callLoggedAt);
  // Exact pre-existing ghost test: missing log, or logged more than the window after the claim.
  const ghost = !logged || logged - claimed > GHOST_WINDOW_MS;
  if (!ghost) return { event: "CLAIM_SUCCESS", delta: 1, level: "INFO" };
  if (simulated === true) return { event: "GHOST_SNATCH", delta: -3, level: "WARN" };
  // Real tenant: nothing logs calls, so absence proves nothing. Leave the score alone.
  return { event: "CLAIM_UNVERIFIED", delta: 0, level: "INFO" };
}
