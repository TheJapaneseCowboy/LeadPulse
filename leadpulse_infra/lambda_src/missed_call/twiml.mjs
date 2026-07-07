/**
 * Pure TwiML shaping (KAN-60) — node builtins only, unit-testable.
 * The greeting is what a caller hears on the live leg before we hang up and
 * text them; brokerage identity is spoken when the tenant metadata carries it
 * and degrades gracefully when it doesn't.
 */

export function xmlEscape(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Same empty TwiML the ingest twilioHandler returns. */
export function emptyTwiml() {
  return "<Response></Response>";
}

/** Spoken greeting + hangup for the live call leg (initial voice request). */
export function voiceGreetingTwiml(brokerageName) {
  const name = String(brokerageName ?? "").trim();
  const who = name ? ` ${xmlEscape(name)}` : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Say voice="alice">Thanks for calling${who}. ` +
    `Sorry we missed you. We will follow up with a text message in a moment. ` +
    `Goodbye!</Say><Hangup/></Response>`
  );
}
