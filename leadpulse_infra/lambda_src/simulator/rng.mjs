/**
 * Deterministic PRNG for the dev simulator (mulberry32) — pure. Seeded from
 * (teamId, tick) so a re-run of the same tick makes the same decisions, which
 * keeps the at-least-once Lambda/EventBridge semantics idempotent-ish and the
 * unit tests reproducible.
 */
export function seedFrom(str) {
  let h = 1779033703 ^ String(str).length;
  for (let i = 0; i < String(str).length; i++) {
    h = Math.imul(h ^ String(str).charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return (h >>> 0) || 1;
}

export function makeRng(seed) {
  let a = typeof seed === "number" ? seed >>> 0 : seedFrom(seed);
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p) => next() < p,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),           // inclusive
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    weighted: (pairs) => {                                                   // [[value, weight], ...]
      const total = pairs.reduce((s, [, w]) => s + w, 0);
      let r = next() * total;
      for (const [v, w] of pairs) { r -= w; if (r <= 0) return v; }
      return pairs[pairs.length - 1][0];
    },
  };
}
