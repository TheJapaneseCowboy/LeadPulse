/**
 * GA4 sales intelligence — server-side Measurement Protocol emitter, pure
 * builders + one bounded sender. Byte-copied into checkout, onboarding,
 * dashboard and fub_oauth_callback (per-Lambda zips; tests/analytics.test.mjs
 * drift-guards the copies). Spec: strategy/AppointmentTurn_GA4_Sales_Intelligence_CTO_Spec_2026-10-12.md
 *
 * Rules this module enforces, so no call site can get them wrong:
 *   - Consent: a server event is sent only for a tenant whose browser gave
 *     analytics consent at checkout (team.analytics.client_id present). No
 *     client id → the event is SKIPPED and logged as a measurement gap.
 *   - Test traffic: simulated / e2e tenants never reach GA4.
 *   - PII: params are allowlisted per event, scalars only, strings capped at
 *     100 chars, anything containing "@" or a phone-like run of digits is
 *     dropped. Free-text errors are never sent — only allowlisted codes.
 *   - Dedup: every emit carries a durable key (event + team + transition)
 *     written with a conditional put INSIDE the tenant partition
 *     (TEAM#<id> / GA4#<event>#<transition>) before the network call, so a
 *     retried webhook, a refreshed page or a repeated poll emits once.
 *   - Never blocks: one attempt, 2.5 s timeout, failures logged
 *     (GA4_EVENT_FAILED) and counted by a CloudWatch metric filter.
 *
 * Revenue: `purchase` is the INITIAL invoice only, value = Stripe's settled
 * amount_subtotal (tax excluded per Google's convention), transaction_id =
 * the Stripe invoice id when present (else subscription id, else session id).
 */

export const MP_ENDPOINT = "https://www.google-analytics.com/mp/collect";
export const MP_DEBUG_ENDPOINT = "https://www.google-analytics.com/debug/mp/collect";
export const GA4_DEDUP_TTL_S = 90 * 86_400;
export const ONBOARDING_VERSION = "2026-10-12.1";
export const ACTIVATION_VERSION = "2026-10-12.1";

/** Allowed params per event (anything else is dropped). */
export const EVENT_PARAMS = Object.freeze({
  purchase:                   ["transaction_id", "currency", "value", "tax", "items", "billing_event_type", "plan_id"],
  checkout_error:             ["error_stage", "error_code", "retryable", "plan_id"],
  account_access_ready:       ["plan_id", "elapsed_seconds", "onboarding_version"],
  sign_up:                    ["method", "plan_id"],
  onboarding_step_completed:  ["step_name", "attempt_no", "onboarding_version"],
  onboarding_step_error:      ["step_name", "error_code", "retryable"],
  registration_submitted:     ["registration_attempt", "registration_type"],
  registration_status_changed:["registration_stage", "status", "reason_code"],
  texting_activated:          ["plan_id", "elapsed_seconds", "activation_version"],
});

export const ERROR_CODES = Object.freeze([
  "checkout_paused", "price_misconfigured", "price_lookup_failed", "unknown_plan", "stripe_error",
  "not_configured", "provider_rejected", "provider_error", "provider_transient", "validation", "unknown",
]);
export const STEP_NAMES = Object.freeze(["fub_connected", "sources_configured", "agents_ready"]);

const PHONE_RE = /\d[\d\s().-]{8,}\d/;

/** Scalar, bounded, PII-free value or undefined. */
export function safeValue(v) {
  if (v == null) return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().slice(0, 100);
    if (!s || s.includes("@") || PHONE_RE.test(s)) return undefined;
    return s;
  }
  return undefined;
}

/** Items array for ecommerce events: fixed shape, no free text. */
export function safeItems(items) {
  if (!Array.isArray(items)) return undefined;
  const out = items.slice(0, 5).map((i) => ({
    item_id: safeValue(i?.item_id), item_name: safeValue(i?.item_name),
    price: safeValue(i?.price), quantity: Number.isFinite(i?.quantity) ? i.quantity : 1,
  })).filter((i) => i.item_id);
  return out.length ? out : undefined;
}

/** Allowlisted, sanitized params for an event. Unknown events → null. */
export function sanitizeParams(event, params = {}) {
  const allowed = EVENT_PARAMS[event];
  if (!allowed) return null;
  const out = {};
  for (const k of allowed) {
    const v = k === "items" ? safeItems(params.items) : safeValue(params[k]);
    if (v !== undefined) out[k] = v;
  }
  if ("error_code" in out && !ERROR_CODES.includes(out.error_code)) out.error_code = "unknown";
  if ("step_name" in out && !STEP_NAMES.includes(out.step_name)) return null;
  return out;
}

/** Measurement Protocol body. engagement_time_msec makes the event count as engaged. */
export function buildMpPayload({ clientId, sessionId = null, event, params, timestampMs = null }) {
  const clean = sanitizeParams(event, params);
  if (!clientId || !clean) return null;
  const p = { engagement_time_msec: 1, ...clean };
  if (sessionId) p.session_id = String(sessionId).slice(0, 32);
  const body = { client_id: String(clientId).slice(0, 64), non_personalized_ads: true, events: [{ name: event, params: p }] };
  // Event time must be within GA4's window (72 h). Never fabricate an older time.
  if (timestampMs && Date.now() - timestampMs < 71 * 3600_000) body.timestamp_micros = Math.floor(timestampMs * 1000);
  return body;
}

/** Durable dedup row inside the tenant partition (purged with the account). */
export function dedupKey(teamId, event, transition = "once") {
  return { PK: `TEAM#${teamId}`, SK: `GA4#${event}#${String(transition).slice(0, 80)}` };
}
export function dedupItem(teamId, event, transition, nowMs = Date.now()) {
  return { ...dedupKey(teamId, event, transition), team_id: teamId, event, transition: String(transition), sent_at: nowMs, expires_at: Math.floor(nowMs / 1000) + GA4_DEDUP_TTL_S };
}
export const DEDUP_CONDITION = "attribute_not_exists(PK)";

/**
 * Acquisition record carried from the browser (checkout body) into Stripe
 * metadata (strings ≤ 500 chars, ≤ 50 keys) and finally onto the tenant row.
 * Only campaign-level fields: never a recipient identifier.
 */
export const UTM_KEYS = Object.freeze(["source", "medium", "campaign", "content", "id"]);
const TOKEN_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
export function acquisitionFromBrowser(a = {}) {
  const out = {};
  const cid = typeof a?.client_id === "string" && /^\d{5,}\.\d{5,}$/.test(a.client_id) ? a.client_id : null;
  const sid = typeof a?.session_id === "string" && /^\d{6,20}$/.test(a.session_id) ? a.session_id : null;
  if (cid) out.ga_client_id = cid;
  if (sid) out.ga_session_id = sid;
  for (const [prefix, touch] of [["utm_", a?.last_touch], ["ft_", a?.first_touch]]) {
    if (!touch || typeof touch !== "object") continue;
    for (const k of UTM_KEYS) { const v = touch[k]; if (typeof v === "string" && TOKEN_RE.test(v)) out[`${prefix}${k}`] = v.toLowerCase(); }
    if (Number.isFinite(touch.at)) out[`${prefix}at`] = String(Math.floor(touch.at));
  }
  return out;
}
/** The tenant-row shape built from Stripe session metadata written by acquisitionFromBrowser. */
export function acquisitionFromMetadata(md = {}) {
  const touch = (prefix) => {
    const t = {};
    for (const k of UTM_KEYS) if (typeof md[`${prefix}${k}`] === "string") t[k] = md[`${prefix}${k}`];
    if (md[`${prefix}at`]) t.at = Number(md[`${prefix}at`]);
    return Object.keys(t).length ? t : null;
  };
  const out = {};
  if (md.ga_client_id) out.client_id = String(md.ga_client_id);
  if (md.ga_session_id) out.session_id = String(md.ga_session_id);
  const last = touch("utm_"), first = touch("ft_");
  if (last) out.last_touch = last;
  if (first) out.first_touch = first;
  return Object.keys(out).length ? out : null;
}

/** Initial-purchase params from a paid Checkout Session (actual settled amounts). */
export function purchaseParams(session) {
  const plan = String(session?.metadata?.plan ?? "team").toLowerCase();
  const subtotal = Number.isFinite(session?.amount_subtotal) ? session.amount_subtotal : session?.amount_total;
  const value = Number.isFinite(subtotal) ? Math.round(subtotal) / 100 : undefined;
  const tax = Number.isFinite(session?.total_details?.amount_tax) ? session.total_details.amount_tax / 100 : undefined;
  return {
    transaction_id: session?.invoice || session?.subscription || session?.id,
    currency: String(session?.currency ?? "usd").toUpperCase(),
    value, tax, billing_event_type: "initial", plan_id: plan,
    items: [{ item_id: `${plan}_monthly`, item_name: `${plan[0].toUpperCase()}${plan.slice(1)} plan (monthly)`, price: value, quantity: 1 }],
  };
}

/**
 * Send one event. Returns { ok, status, skipped? }. Never throws.
 *   secret   { measurement_id, api_secret } or null → skipped not_configured
 *   clientId from team.analytics.client_id → null → skipped no_consent
 */
export async function sendGa4({ secret, clientId, sessionId, event, params, timestampMs, fetchImpl = globalThis.fetch, timeoutMs = 2_500, debug = false } = {}) {
  if (!secret?.measurement_id || !secret?.api_secret) return { ok: false, skipped: "not_configured" };
  if (!clientId) return { ok: false, skipped: "no_consent" };
  const body = buildMpPayload({ clientId, sessionId, event, params, timestampMs });
  if (!body) return { ok: false, skipped: "invalid_event" };
  const url = `${debug ? MP_DEBUG_ENDPOINT : MP_ENDPOINT}?measurement_id=${encodeURIComponent(secret.measurement_id)}&api_secret=${encodeURIComponent(secret.api_secret)}`;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctrl?.signal });
    let validation = null;
    if (debug) { try { validation = await r.json(); } catch { validation = null; } }
    return { ok: r.status >= 200 && r.status < 300, status: r.status, validation };
  } catch (e) {
    return { ok: false, status: 0, error: e?.name === "AbortError" ? "timeout" : "network" };
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * emitAnalytics — the one call site helper. `ddb` is a DocumentClient scoped
 * to the tenant (or the plain client); `getSecret()` returns the GA4 secret or
 * null. Logs one JSON line per outcome: GA4_EVENT_SENT | GA4_EVENT_SKIPPED
 * (reason) | GA4_EVENT_DUPLICATE | GA4_EVENT_FAILED.
 */
export async function emitAnalytics({ ddb, PutCommand, getSecret, teamId, team, event, params, transition = "once", clientId = null, sessionId = null, timestampMs = null, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const base = { event: "GA4_EVENT", ga4_event: event, teamId: teamId ?? null, ts: Date.now() };
  try {
    if (team?.simulated === true || team?.e2e === true) { log({ ...base, event: "GA4_EVENT_SKIPPED", reason: "test_tenant" }); return { skipped: "test_tenant" }; }
    const cid = clientId ?? team?.analytics?.client_id ?? null;
    const sid = sessionId ?? team?.analytics?.session_id ?? null;
    if (!cid) { log({ ...base, event: "GA4_EVENT_SKIPPED", reason: "no_consent" }); return { skipped: "no_consent" }; }
    if (teamId && ddb && PutCommand) {
      try { await ddb.send(new PutCommand({ TableName: process.env.TABLE_NAME, Item: dedupItem(teamId, event, transition), ConditionExpression: DEDUP_CONDITION })); }
      catch (e) { if (e?.name === "ConditionalCheckFailedException") { log({ ...base, event: "GA4_EVENT_DUPLICATE", transition }); return { skipped: "duplicate" }; } throw e; }
    }
    const secret = typeof getSecret === "function" ? await getSecret() : null;
    const r = await sendGa4({ secret, clientId: cid, sessionId: sid, event, params, timestampMs });
    if (r.skipped) { log({ ...base, event: "GA4_EVENT_SKIPPED", reason: r.skipped }); return r; }
    log({ ...base, event: r.ok ? "GA4_EVENT_SENT" : "GA4_EVENT_FAILED", status: r.status ?? null, error: r.error ?? null, transition });
    return r;
  } catch (e) {
    log({ ...base, event: "GA4_EVENT_FAILED", error: String(e?.message ?? e).slice(0, 120) });
    return { ok: false, error: "exception" };
  }
}
