/**
 * Pure comms helpers for the AI lambda — node builtins only, unit-testable in CI
 * and bundled with index.mjs. Byte-identical copy in missed_call/comms.mjs
 * (per-directory zips); tests/missed_call.test.mjs drift-guards the pair.
 *
 * TCPA quiet-hours gate: we send NO outbound SMS before 8am or at/after 8pm
 * local (FL, OK and MD forbid texting after 8pm local; one constant for all). Messages produced during quiet hours are deferred and flushed at
 * ~08:05 local.
 *
 * Time zone is resolved from the NANP area code via area_tz.mjs (IANA zones,
 * DST-correct through Intl — no tz database dependency). Area codes that
 * straddle a zone boundary carry every candidate zone: a number is treated as
 * quiet if it is quiet in ANY candidate zone, and the flush time is the LATEST
 * 08:05 among them — the conservative reading for compliance. Unknown or
 * non-geographic codes fall back to DEFAULT_ZONES (Eastern, the previous
 * default).
 */
import { AREA_TZ } from "./area_tz.mjs";

export const DEFAULT_ZONES = Object.freeze(["America/New_York"]);
export const QUIET_START_HOUR = 20;  // at/after 8pm local → quiet
export const QUIET_END_HOUR   = 8;   // before 8am local → quiet
const FLUSH_HOUR = 8, FLUSH_MINUTE = 5; // 08:05 local

/** NANP area code from any phone formatting; null when not a 10/11-digit NANP number. */
export function areaCodeOf(phone) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1, 4);
  if (digits.length === 10) return digits.slice(0, 3);
  return null;
}

/** Candidate IANA zones for the number (never empty). */
export function zonesForPhone(phone) {
  const ac = areaCodeOf(phone);
  return (ac && AREA_TZ[ac]) || DEFAULT_ZONES;
}

const _fmt = new Map();
function formatter(tz) {
  let f = _fmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
    _fmt.set(tz, f);
  }
  return f;
}

/** Wall-clock parts {year, month(1-12), day, hour(0-23), minute} of an instant in a zone. */
export function wallClockIn(tz, nowMs = Date.now()) {
  const out = {};
  for (const p of formatter(tz).formatToParts(new Date(nowMs))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0; // defensive: some engines emit 24 at midnight
  return out;
}

/** UTC instant for a wall-clock time in a zone (DST-safe; converges in ≤2 passes). */
export function zonedTimeToUtc(tz, { year, month, day, hour = 0, minute = 0 }) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const w = wallClockIn(tz, guess);
    const asIf = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
    guess += target - asIf;
  }
  return guess;
}

/** Local hour (0-23) in the number's primary candidate zone. */
export function localHour(phone, nowMs = Date.now()) {
  return wallClockIn(zonesForPhone(phone)[0], nowMs).hour;
}

/** TCPA quiet hours: true if before 8am or at/after 8pm in ANY candidate zone. */
export function isQuietHours(phone, nowMs = Date.now()) {
  return zonesForPhone(phone).some((tz) => {
    const h = wallClockIn(tz, nowMs).hour;
    return h < QUIET_END_HOUR || h >= QUIET_START_HOUR;
  });
}

/**
 * The next 08:05 local time as a UTC ISO string — when a quiet-hours message
 * should be flushed. Pre-dawn (e.g. 2am) → today 08:05; evening (>=8pm) →
 * tomorrow 08:05. With several candidate zones the LATEST 08:05 wins.
 */
export function nextFlushAtISO(phone, nowMs = Date.now()) {
  const flushMin = FLUSH_HOUR * 60 + FLUSH_MINUTE;
  const candidates = zonesForPhone(phone).map((tz) => {
    const w = wallClockIn(tz, nowMs);
    const dayOffset = (w.hour * 60 + w.minute) >= flushMin ? 1 : 0;
    return zonedTimeToUtc(tz, { year: w.year, month: w.month, day: w.day + dayOffset, hour: FLUSH_HOUR, minute: FLUSH_MINUTE });
  });
  return new Date(Math.max(...candidates)).toISOString();
}

/**
 * Append the required FIRST-message disclosure (KAN-25 / A2P 10DLC): identify the
 * brokerage, give opt-out, note rates. No-op if empty or the text already carries
 * a STOP notice. Only call on the first outbound to a given lead.
 */
export function appendOptOutDisclosure(text, brokerage) {
  if (!text) return text;
  if (/\bstop\b/i.test(text)) return text; // already discloses opt-out
  const who = brokerage ? `— ${String(brokerage).trim()}. ` : "";
  return `${String(text).trim()} ${who}Reply STOP to opt out. Msg & data rates may apply.`;
}
