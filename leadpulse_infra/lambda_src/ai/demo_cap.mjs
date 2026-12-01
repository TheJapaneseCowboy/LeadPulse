/**
 * Public demo leads (source "demo", ingest/demo.mjs) — pure, node builtins only.
 *
 * Two rules the AI loop applies to a demo lead and to nothing else:
 *   - at most DEMO_MAX_OUTBOUND assistant texts per conversation; the last
 *     one carries DEMO_CLOSING, later inbound texts are stored and left
 *     unanswered (no model call, no send, no spend),
 *   - every conversation row expires after DEMO_TTL_S instead of the 180-day
 *     lead window, matching the demo LEAD row written by ingest.
 * The hot-lead handoff to the roster is not counted: it goes to the team's
 * agents, not to the visitor, and it is what the demo is meant to show.
 */
export const DEMO_MAX_OUTBOUND = 5;
export const DEMO_TTL_S        = 86_400;
export const DEMO_CLOSING      = "That's the end of this AppointmentTurn demo — thanks for trying it. A real lead would keep going from here.";

export function isDemoLead(leadRow) {
  return leadRow?.source === "demo";
}

/** Conversation-row TTL (seconds) for this lead. */
export function convTtlForLead(leadRow, defaultTtlS = 15_552_000) {
  return isDemoLead(leadRow) ? DEMO_TTL_S : defaultTtlS;
}

/**
 * demoPolicy({ leadRow, history, max }) →
 *   { isDemo, assistantTurns, exhausted, isLast }
 * exhausted: the cap is reached, send nothing. isLast: the next assistant
 * text is the final one and must carry the closing line.
 */
export function demoPolicy({ leadRow, history = [], max = DEMO_MAX_OUTBOUND } = {}) {
  const assistantTurns = (Array.isArray(history) ? history : []).filter((m) => m?.role === "assistant").length;
  if (!isDemoLead(leadRow)) return { isDemo: false, assistantTurns, exhausted: false, isLast: false };
  return { isDemo: true, assistantTurns, exhausted: assistantTurns >= max, isLast: assistantTurns === max - 1 };
}

export function appendDemoClosing(text, closing = DEMO_CLOSING) {
  const t = String(text ?? "").trim();
  if (!t) return closing;
  return `${t} ${closing}`;
}
