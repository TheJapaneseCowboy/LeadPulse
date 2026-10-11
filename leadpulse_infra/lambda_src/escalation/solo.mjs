/**
 * Pure solo-tenant escalation helpers (KAN-19) — node builtins only, so they
 * are unit-testable in CI without npm install AND bundled into the escalation
 * zip. Tested in tests/escalation_solo.test.mjs.
 *
 * Why this file duplicates two tiny helpers from routing/handoff.mjs: each
 * Lambda zip contains ONLY its own source dir (lambda.tf archive_file), so
 * escalation cannot import across lambda_src/ directories at runtime. The
 * test suite asserts SOLO_BROKER_AGENT_ID stays in sync with routing.
 *
 * Why the timeout path must NOT write LPP events for the implicit broker:
 * writeLPPEvent's UpdateCommand uses `ADD lpp_score :d` on
 * TEAM#<id> / AGENT#<agentId>. For the solo marker that upsert would CREATE a
 * phantom AGENT#SOLO_BROKER roster row (score -1, no status), the roster would
 * no longer be empty, and every future handoff for the tenant would fall into
 * the red-zone blast (which filters status === "ACTIVE") and notify nobody —
 * permanently re-breaking solo routing. So: no penalty, no bonus, no phantom
 * rows; the timeout action for a solo tenant is a single broker re-notify.
 */

// Must match routing/handoff.mjs SOLO_BROKER_AGENT_ID (sync enforced by test).
export const SOLO_BROKER_AGENT_ID = "SOLO_BROKER";

export function isSoloBrokerAgent(agentId) {
  return agentId === SOLO_BROKER_AGENT_ID;
}

// Best-effort E.164 (US default) — Twilio requires it. Same algorithm as
// routing/handoff.mjs; METADATA.broker_phone is stored as raw trimmed input.
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

/** Broker contact from TEAM METADATA, or null when unusable. */
export function brokerRenotifyTarget(teamMeta) {
  const phone = toE164(teamMeta?.broker_phone);
  if (!phone) return null;
  return { phone_number: phone, name: teamMeta.broker_name ?? "Broker" };
}

/**
 * What to do when a dispatched lead is still PENDING after the 3-min timer.
 *
 * Returns one of:
 *   { penalize: true,  action: "FAILOVER_BLAST" }                — roster agent (unchanged behavior)
 *   { penalize: false, action: "RENOTIFY_BROKER", broker }       — solo tenant, broker reachable
 *   { penalize: false, action: "NONE", reason: "NO_BROKER_CONTACT" } — solo tenant, nothing to dial
 */
export function timeoutDecision({ agentId, teamMeta }) {
  if (!isSoloBrokerAgent(agentId)) {
    return { penalize: true, action: "FAILOVER_BLAST" };
  }
  const broker = brokerRenotifyTarget(teamMeta);
  if (!broker) return { penalize: false, action: "NONE", reason: "NO_BROKER_CONTACT" };
  return { penalize: false, action: "RENOTIFY_BROKER", broker };
}

// Must match routing/handoff.mjs CLAIM_PAGE_PATH / claimUrlFor byte-for-byte
// (sync enforced by test). The claim page is served under /dashboard/.
export const CLAIM_PAGE_PATH = "/dashboard/claim.html";

/**
 * Claim/steal URL builder. The base follows the environment: APP_BASE_URL is
 * set in the Lambda env for non-prod only (lambda.tf), so prod defaults to
 * the prod host — product code is identical in every environment.
 */
export function claimUrlFor(token, { steal = false, baseUrl = process.env.APP_BASE_URL ?? "https://app.appointmentturn.com" } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return `${base}${CLAIM_PAGE_PATH}?token=${encodeURIComponent(token)}${steal ? "&steal=1" : ""}`;
}

/** Reminder SMS body — lead details + claim path (KAN-19 AC 3). */
export function buildSoloRenotifySms(lead, claimUrl) {
  const leadName = lead?.name ?? "A lead";
  const property = lead?.property_address ?? "a property";
  return [
    `⏰ Reminder — unclaimed lead: ${leadName} is interested in ${property}.`,
    `Tap to claim: ${claimUrl}`,
  ].join(" ");
}
