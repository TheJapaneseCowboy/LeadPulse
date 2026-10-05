/**
 * Dev-simulator cadence — pure. Decides how many leads arrive on a tick and
 * when a persona replies. Lead-local time for every mock phone is US Eastern:
 * the fictional 500 area code is unknown to ai/comms.mjs, whose DEFAULT_ZONES
 * is America/New_York, and that is the zone the AI's quiet-hours window uses.
 * The arrival curve is therefore expressed in Eastern wall-clock hours.
 */

export const TICK_MINUTES   = 15;
export const DEFAULT_DAILY_LEADS = 3.5;      // "3–4 leads a day"
export const LEAD_TZ = "America/New_York";

/** Hour-of-day weights (lead-local). Sum is irrelevant; shape is what matters. */
export const HOUR_WEIGHTS = Object.freeze([
  0.1, 0.05, 0.05, 0.05, 0.05, 0.1, 0.4, 0.9,   // 00–07
  1.6, 1.8, 1.7, 1.5, 1.4, 1.5, 1.6, 1.6,       // 08–15
  1.7, 1.9, 2.0, 1.8, 1.2, 0.8, 0.5, 0.2,       // 16–23
]);

const _hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: LEAD_TZ, hourCycle: "h23", hour: "2-digit" });
export function localHour(nowMs, tz = LEAD_TZ) {
  const f = tz === LEAD_TZ ? _hourFmt : new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit" });
  return Number(f.formatToParts(new Date(nowMs)).find((p) => p.type === "hour")?.value ?? 0) % 24;
}

/** UTC offset (hours) of `tz` at `nowMs` — used to place backfill events at local hours. */
export function utcOffsetHours(nowMs, tz = LEAD_TZ) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(nowMs));
  const g = (t) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"));
  return Math.round((asUtc - Math.floor(nowMs / 60_000) * 60_000) / 3_600_000);
}

/** Expected leads in one tick at this hour, scaled so the day totals `dailyRate`. */
export function expectedLeadsThisTick({ nowMs, dailyRate = DEFAULT_DAILY_LEADS, tickMinutes = TICK_MINUTES, tz = LEAD_TZ } = {}) {
  const total = HOUR_WEIGHTS.reduce((s, w) => s + w, 0);
  const share = HOUR_WEIGHTS[localHour(nowMs, tz)] / total;     // share of the day's leads in this hour
  return dailyRate * share * (tickMinutes / 60);
}

/** Poisson draw with mean λ (Knuth; λ is small here). */
export function poisson(lambda, rng) {
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= rng.next(); } while (p > L);
  return k - 1;
}

export function leadsDueThisTick(opts, rng) {
  return poisson(expectedLeadsThisTick(opts), rng);
}

/**
 * When the persona answers an AI text sent at `sentMs`. Returns null when the
 * persona never answers (silent). Next-day personas answer 14–20 h later.
 */
export function replyDueMs({ sentMs, behaviour, sim, rng, turnIndex = 0 } = {}) {
  if (!behaviour) return null;
  if (sim?.silent && turnIndex === 0) return null;                       // never engages
  if (turnIndex >= behaviour.maxTurns) return null;                       // went quiet
  if (sim?.next_day && turnIndex === 0) return sentMs + rng.int(14 * 60, 20 * 60) * 60_000;
  const [lo, hi] = behaviour.delayMin;
  return sentMs + rng.int(lo, hi) * 60_000;
}

/** Backfill: lead creation instants spread over `days`, 3–4 per day, daytime-weighted. */
export function backfillArrivals({ nowMs, days = 21, rng, tz = LEAD_TZ } = {}) {
  const out = [];
  const dayMs = 86_400_000;
  for (let d = days; d >= 1; d--) {
    const n = rng.chance(0.5) ? 3 : 4;
    const dayStart = nowMs - d * dayMs;
    const offsetH = utcOffsetHours(dayStart, tz);
    for (let i = 0; i < n; i++) {
      const hour = rng.weighted(HOUR_WEIGHTS.map((w, h) => [h, w]));
      const utcHour = (((hour - offsetH) % 24) + 24) % 24;
      const base = new Date(dayStart); base.setUTCHours(utcHour, rng.int(0, 59), rng.int(0, 59), 0);
      out.push(base.getTime());
    }
  }
  return out.sort((a, b) => a - b);
}
