/**
 * Pure opt-out / opt-in keyword detection — node builtins only, unit-testable.
 * TCPA: honor STOP-family keywords (cease messaging); START-family re-subscribes.
 * Matches the first word of the message, case-insensitive, punctuation-stripped,
 * mirroring how carriers treat a single keyword. The set must cover every
 * keyword the legal page lists (STOP, QUIT, END, CANCEL, UNSUBSCRIBE, OPT-OUT,
 * REVOKE); tests/legal_page.test.mjs asserts it.
 */
const OPT_OUT = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "revoke"]);
const OPT_IN = new Set(["start", "unstop", "yes"]);

/** Normalized first word ("Opt-Out!" → "optout"); "" for empty / non-string input. */
export function firstKeyword(text) {
  const first = String(text ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  return first.replace(/[^a-z]/g, "");
}

export function isOptOut(text) {
  return OPT_OUT.has(firstKeyword(text));
}

export function isOptIn(text) {
  return OPT_IN.has(firstKeyword(text));
}
