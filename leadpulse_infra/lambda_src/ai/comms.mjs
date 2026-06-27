/**
 * Pure comms helpers for the AI lambda — node builtins only, unit-testable in CI
 * and bundled with index.mjs.
 *
 * TCPA quiet-hours gate: we send NO outbound SMS before 8am or at/after 9pm
 * local. Messages produced during quiet hours are deferred and flushed at
 * ~08:05 local. Timezone is approximated from the US area code (the same crude
 * map nurture uses — good enough without a full tz database).
 */

// Area-code first digit → approximate UTC offset (hours).
const AREA_CODE_OFFSETS = { "2": -5, "3": -5, "4": -6, "5": -6, "6": -5, "7": -7, "8": -8, "9": -8 };

export function areaOffsetHours(phone) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length < 4) return -5; // default Eastern
  const areaFirst = digits[digits.startsWith("1") ? 1 : 0];
  return AREA_CODE_OFFSETS[areaFirst] ?? -5;
}

export function localHour(phone, nowMs = Date.now()) {
  return new Date(nowMs + areaOffsetHours(phone) * 3_600_000).getUTCHours();
}

/** TCPA quiet hours: true before 8am or at/after 9pm local. */
export function isQuietHours(phone, nowMs = Date.now()) {
  const h = localHour(phone, nowMs);
  return h < 8 || h >= 21;
}

/**
 * The next 08:05 local time as a UTC ISO string — when a quiet-hours message
 * should be flushed. Pre-dawn (e.g. 2am) → today 08:05; evening (>=9pm) →
 * tomorrow 08:05.
 */
export function nextFlushAtISO(phone, nowMs = Date.now()) {
  const offset = areaOffsetHours(phone);
  const local = new Date(nowMs + offset * 3_600_000);
  const y = local.getUTCFullYear(), mo = local.getUTCMonth(), d = local.getUTCDate();
  const localMinutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const FLUSH_MIN = 8 * 60 + 5; // 08:05
  const dayOffset = localMinutes >= FLUSH_MIN ? 1 : 0;
  const targetLocalMs = Date.UTC(y, mo, d + dayOffset, 8, 5, 0);
  return new Date(targetLocalMs - offset * 3_600_000).toISOString();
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
