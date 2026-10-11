/**
 * Pure provenance/tag gate + FUB→LeadPulse mapping — node builtins only.
 *
 * The gate's whole job is to enroll ONLY genuine inbound inquiries and to never
 * sweep the agent's existing database / cold / imported / manually-added
 * contacts. This is the TCPA boundary (only a lead who initiated the inquiry has
 * the consent basis for outreach), so the policy is conservative / default-deny.
 *
 * Order of checks (fail fast on the strongest signals first):
 *   1. Temporal:   created before the FUB connection  → never enroll (the DB).
 *   2. Exclude:    source/tag on the exclude list      → never enroll (imports).
 *   3. Allowlist:  if the tenant configured an allowlist, the lead MUST match it.
 *                  If NO allowlist is configured, deny (no rules = nothing flows).
 *   4. Reachable:  must have a phone for SMS outreach.
 */

// Substrings that mark cold/imported/manual provenance, matched case-insensitively.
export const DEFAULT_EXCLUDE_SOURCES = [
  "import", "imported", "csv", "bulk", "manual", "migration", "spreadsheet", "smart list", "smartlist",
];

function lc(s) {
  return String(s ?? "").trim().toLowerCase();
}

/** Coerce a FUB timestamp (ISO string or epoch s/ms) to epoch seconds, or null. */
export function toEpochSeconds(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

export function firstPhone(person) {
  const phones = Array.isArray(person?.phones) ? person.phones : [];
  for (const p of phones) {
    const v = String(p?.value ?? "").trim();
    if (v) return v;
  }
  return "";
}

export function firstEmail(person) {
  const emails = Array.isArray(person?.emails) ? person.emails : [];
  for (const e of emails) {
    const v = String(e?.value ?? "").trim();
    if (v) return v;
  }
  return "";
}

export function fullName(person) {
  if (person?.name) return String(person.name).trim();
  return [person?.firstName, person?.lastName].filter(Boolean).join(" ").trim();
}

function tagList(person) {
  return (Array.isArray(person?.tags) ? person.tags : []).map(lc);
}

/**
 * Decide whether a FUB person is a genuine inbound inquiry to enroll.
 * Returns { enroll: boolean, reason: string }.
 */
export function isGenuineInboundLead(person, rules = {}, connectedAtS = 0) {
  const src = lc(person?.source);
  const tags = tagList(person);
  const createdS = toEpochSeconds(person?.created ?? person?.createdAt);

  // 1) Temporal gate — never sweep contacts that predate the connection.
  if (Number(connectedAtS) > 0 && createdS != null && createdS < Number(connectedAtS)) {
    return { enroll: false, reason: "pre_connect" };
  }

  // 2) Hard excludes — cold / imported / manual provenance.
  const excludeSources = (rules.excludeSources ?? DEFAULT_EXCLUDE_SOURCES).map(lc);
  if (src && excludeSources.some((x) => src.includes(x))) {
    return { enroll: false, reason: "excluded_source" };
  }
  const excludeTags = (rules.excludeTags ?? []).map(lc);
  if (excludeTags.length && tags.some((t) => excludeTags.includes(t))) {
    return { enroll: false, reason: "excluded_tag" };
  }

  // 3) Allowlist — default-deny. The tenant must approve sources/tags before any
  //    lead flows (AC: "Only leads matching approved source/tag rules are enrolled").
  const allowSources = (rules.allowSources ?? []).map(lc);
  const allowTags = (rules.allowTags ?? []).map(lc);
  if (allowSources.length === 0 && allowTags.length === 0) {
    return { enroll: false, reason: "no_rules_configured" };
  }
  const okSource = allowSources.length > 0 && src && allowSources.includes(src);
  const okTag = allowTags.length > 0 && tags.some((t) => allowTags.includes(t));
  if (!okSource && !okTag) {
    return { enroll: false, reason: "not_allowlisted" };
  }

  // 4) Reachability — SMS outreach needs a phone.
  if (!firstPhone(person)) {
    return { enroll: false, reason: "no_phone" };
  }

  return { enroll: true, reason: "ok" };
}

/**
 * Which allowlist rule a person matched — evidence for the consent record
 * ({ kind: "source" | "tag", value }), or null when nothing matches. Pure
 * bookkeeping: it never decides enrollment (isGenuineInboundLead does), so a
 * recorded label can never widen permission.
 */
export function matchedIntakeRule(person, rules = {}) {
  const src = lc(person?.source);
  const allowSources = (rules.allowSources ?? []).map(lc);
  if (src && allowSources.includes(src)) return { kind: "source", value: src };
  const allowTags = (rules.allowTags ?? []).map(lc);
  const tag = tagList(person).find((t) => allowTags.includes(t));
  return tag ? { kind: "tag", value: tag } : null;
}

/** Best-effort E.164 (US default) — the LEAD key, Twilio and the takeover
 * pause all compare phones as E.164 (ingest looks replies up by Twilio's
 * E.164 `From`, so a raw-formatted FUB phone could never match its own lead). */
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

/** Map a FUB person into the normalized lead the AI pipeline consumes (matches ingest). */
export function normalizeFubPerson(person, teamId) {
  const phone = toE164(firstPhone(person));
  return {
    team_id: teamId,
    lead_id: `LEAD#${phone}`,
    fub_person_id: String(person?.id ?? ""),
    phone,
    name: fullName(person) || null,
    email: firstEmail(person) || null,
    source: person?.source ?? "unknown",
    property_address: null, // FUB person has no inline property; enriched later if available
    price: null,
    opted_in: true,
    received_at: new Date().toISOString(),
    is_new_lead: true,
  };
}

/** Idempotency key so an at-least-once webhook redelivery can't double-enroll. */
export function dedupKey(teamId, personId) {
  return `FUBDEDUP#${teamId}#${personId}`;
}
