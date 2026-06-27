/**
 * Pure availability / slot generation for conversational booking (KAN-17) —
 * node builtins only (Intl for DST-correct timezone math), unit-testable in CI.
 *
 * Given an agent's working hours (per weekday, in their IANA timezone), a
 * meeting duration + buffer, and the agent's busy intervals (UTC, from Google
 * free/busy + existing appointments), produce concrete open candidate slots in
 * absolute UTC. The AI proposes from these; it never invents times.
 */

// Default meeting durations (minutes) by type — phone / consult / showing.
export const DURATIONS_MIN = { phone: 15, consult: 30, showing: 45 };

// Offset (minutes, east-positive) of `tz` at the given UTC instant. Uses Intl so
// DST is handled correctly without a tz database dependency.
function tzOffsetMinutes(instantMs, tz) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = {};
  for (const part of dtf.formatToParts(new Date(instantMs))) p[part.type] = part.value;
  const hour = p.hour === "24" ? "00" : p.hour;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +hour, +p.minute, +p.second);
  return (asUTC - instantMs) / 60000;
}

// Convert a wall-clock time in `tz` to absolute UTC epoch ms.
function wallClockToUTC(y, mo, d, hh, mm, tz) {
  const guess = Date.UTC(y, mo, d, hh, mm);
  return guess - tzOffsetMinutes(guess, tz) * 60000;
}

// Weekday (0=Sun..6=Sat) of a UTC instant, as seen in `tz`.
export function weekdayInTz(instantMs, tz) {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(instantMs));
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

// Calendar Y/M/D in `tz` for a UTC instant.
function ymdInTz(instantMs, tz) {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(instantMs)).split("-").map(Number);
  return { y, mo: m - 1, d };
}

function parseHM(s) {
  const [h, m] = String(s).split(":").map(Number);
  return h * 60 + (m || 0);
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Generate open candidate slots.
 * @param {object}  workingHours  map weekday(0-6) → { open:"09:00", close:"18:30" } | null (closed)
 * @param {string}  tz            agent IANA timezone, e.g. "America/New_York"
 * @param {number}  durationMin   meeting length
 * @param {number}  bufferMin     min gap kept around existing busy blocks
 * @param {Array}   busy          [{ start: ms, end: ms }] UTC busy intervals
 * @param {number}  fromMs        earliest acceptable start (UTC ms); no past slots
 * @param {number}  days          how many days forward to scan
 * @param {number}  granularityMin slot step
 * @param {number}  maxSlots      cap the returned candidates
 * @returns {Array} [{ startMs, endMs, startISO, endISO }]
 */
export function generateCandidateSlots({
  workingHours, tz, durationMin, bufferMin = 0, busy = [],
  fromMs = Date.now(), days = 7, granularityMin = 15, maxSlots = 6,
}) {
  const slots = [];
  const busyPadded = busy.map((b) => ({ start: b.start - bufferMin * 60000, end: b.end + bufferMin * 60000 }));

  for (let dayIdx = 0; dayIdx < days && slots.length < maxSlots; dayIdx++) {
    const dayInstant = fromMs + dayIdx * 86_400_000;
    const wh = workingHours[weekdayInTz(dayInstant, tz)];
    if (!wh) continue; // closed that weekday

    const { y, mo, d } = ymdInTz(dayInstant, tz);
    const openMin = parseHM(wh.open);
    const closeMin = parseHM(wh.close);

    for (let m = openMin; m + durationMin <= closeMin && slots.length < maxSlots; m += granularityMin) {
      const startMs = wallClockToUTC(y, mo, d, Math.floor(m / 60), m % 60, tz);
      const endMs = startMs + durationMin * 60000;
      if (startMs < fromMs) continue; // no slots in the past
      if (busyPadded.some((b) => overlaps(startMs, endMs, b.start, b.end))) continue;
      slots.push({ startMs, endMs, startISO: new Date(startMs).toISOString(), endISO: new Date(endMs).toISOString() });
    }
  }
  return slots;
}
