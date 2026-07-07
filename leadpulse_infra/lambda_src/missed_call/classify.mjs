/**
 * Pure missed-call classification (KAN-60) — node builtins only, unit-testable.
 *
 * One route handles BOTH Twilio voice webhook shapes:
 *
 *   1. The initial voice request (the number's voiceUrl): CallStatus "ringing" —
 *      Twilio is asking for TwiML for the live call. In the MVP nothing ever
 *      answers the tenant's Twilio number (no <Dial> forwarding until the V1
 *      enhanced scope), so a live inbound call reaching this webhook IS the
 *      missed call: greet + hang up + text back. This is also what guarantees
 *      the < 60 s SMS SLA — no status callback round-trip is needed.
 *
 *   2. Status / <Dial>-action callbacks: CallStatus (or DialCallStatus once V1
 *      adds forwarding) reports the outcome — no-answer / busy / failed /
 *      canceled are missed; completed / answered / in-progress mean the call
 *      was taken → NO text. DialCallStatus, when present, is authoritative
 *      (it describes the forwarded leg a human would have answered).
 *
 * Double-fire across the two shapes (e.g. voice request, then a "canceled"
 * status callback) is defused by the caller's CallSid dedup marker
 * (records.mjs callEventDedupItem).
 */
export const MISSED_STATUSES = new Set(["no-answer", "busy", "failed", "canceled"]);
export const ANSWERED_STATUSES = new Set(["completed", "answered", "in-progress"]);

const norm = (v) => String(v ?? "").trim().toLowerCase();

/**
 * → { outcome: "missed" | "answered" | "ignore", reason, respondTwiml }
 * respondTwiml: true when Twilio will read the response body as TwiML for a
 * live call leg (initial voice request, <Dial> action callback); status
 * callbacks ignore the body, so an empty <Response/> suffices there.
 */
export function classifyCall(params = {}) {
  const direction = norm(params.Direction) || "inbound";
  if (!direction.startsWith("inbound")) {
    // Our own outbound legs (e.g. V1 forwarding) must never trigger a text-back.
    return { outcome: "ignore", reason: "not_inbound", respondTwiml: false };
  }

  const dial = norm(params.DialCallStatus);
  if (dial) {
    if (MISSED_STATUSES.has(dial)) return { outcome: "missed", reason: `dial_${dial}`, respondTwiml: true };
    return { outcome: "answered", reason: `dial_${dial}`, respondTwiml: true };
  }

  const status = norm(params.CallStatus);
  if (MISSED_STATUSES.has(status)) {
    return { outcome: "missed", reason: status, respondTwiml: false };
  }
  if (ANSWERED_STATUSES.has(status)) {
    return { outcome: "answered", reason: status, respondTwiml: false };
  }
  // ringing / queued / initiated / absent → the initial inbound voice request.
  return { outcome: "missed", reason: "unanswered_inbound", respondTwiml: true };
}

/**
 * E.164-ish guard: anonymous / restricted callers arrive as "Anonymous",
 * "Restricted", "Unavailable" or similar — there is no number to text, so the
 * handler greets and stops. (Twilio's "+266696687" ANONYMOUS sentinel is not
 * detectable by shape; the send simply fails non-fatally for those.)
 */
export function isTextableCaller(from) {
  return /^\+\d{8,15}$/.test(String(from ?? ""));
}
