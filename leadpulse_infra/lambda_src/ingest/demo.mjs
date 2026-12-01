/**
 * Public demo intake (pure, node builtins only).
 *
 * The signed webhook needs the tenant's HMAC secret, which a public page can
 * never carry. The demo page therefore posts to the SAME route with `?demo=1`
 * and no signature (a query string, not a custom header: the API's CORS
 * allow-list only admits content-type / authorization / x-webhook-signature,
 * apigateway.tf, and a custom header fails the browser preflight before the
 * Lambda runs — found on dev 2026-12-01), and the handler accepts it ONLY
 * for a tenant whose METADATA row carries `demo_public: true` (set by the
 * operator with tooling_test_scripts/set_demo_public.mjs). Everything the page
 * knows a stranger knows, so every protection lives here, server-side:
 *
 *   - the phone must be a valid NANP mobile-shaped number (+1, no 555/N11),
 *   - the consent checkbox, the VERBATIM consent text and the capture URL are
 *     mandatory and the text must equal DEMO_CONSENT_TEXT (the stored record
 *     is then exactly what the page displayed),
 *   - the listing (address, price) and the lead name are NEVER taken from the
 *     client as-is: both feed the AI system prompt (ai/index.mjs). The listing
 *     is the tenant's `demo_listing` or DEMO_LISTING; the name is reduced to
 *     letters, spaces, apostrophes and hyphens, 40 chars max,
 *   - DynamoDB-enforced caps: one send per phone per 24 h, `ipPerDay` per
 *     source IP per UTC day, `tenantPerDay` per tenant per UTC day (operator
 *     tunable through `demo_daily_cap`, clamped).
 *
 * Per-tenant, never per environment: the flag lives on the tenant row, like
 * `simulated`. A prod tenant without the flag answers 404 to a demo request.
 */
import crypto from "node:crypto";

export const DEMO_QUERY  = "demo";   // ?demo=1 marks a demo request
export const DEMO_SOURCE = "demo";
export const DEMO_ROUTE_KEY = "POST /v1/webhook/ingest/{teamId}";

/** Shown verbatim on code/website/demo.html; tests/demo_page.test.mjs asserts the two match. */
export const DEMO_CONSENT_TEXT =
  "I agree to receive automated text messages from AppointmentTurn at the mobile number I entered, " +
  "as part of this demo. This is not a real listing or a real offer. Msg & data rates may apply. " +
  "Reply STOP at any time to opt out. One demo conversation per number per day.";

/** Fallback listing when the tenant row has no valid `demo_listing`. */
export const DEMO_LISTING = Object.freeze({
  address: "1189 Shadow Creek Blvd, Buda, TX 78610",
  price:   "$489,000",
});

export const DEMO_LIMITS = Object.freeze({
  phoneCooldownS:   86_400,  // one demo conversation per number per day
  rowTtlS:          86_400,  // demo LEAD + dedup rows expire with the cooldown (24 h)
  ipPerDay:         3,       // sends per source IP per UTC day
  tenantPerDay:     25,      // default sends per tenant per UTC day
  tenantPerDayMin:  1,
  tenantPerDayMax:  200,     // hard ceiling whatever `demo_daily_cap` says
  bodyMaxBytes:     4_096,
  nameMax:          40,
  counterTtlS:      172_800, // day counters live 48 h (TTL sweeps are lazy)
});

/** Header lookup tolerant of the casing API Gateway or a direct invoke uses. */
export function headerValue(event, name) {
  const headers = event?.headers;
  if (!headers || typeof headers !== "object") return undefined;
  const want = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want) return v;
  }
  return undefined;
}

/** A demo request: the ingest route with `demo=1` in the query string. */
export function isDemoRequest(event) {
  const onRoute = event?.routeKey === DEMO_ROUTE_KEY ||
    (!!event?.rawPath && /\/v1\/webhook\/ingest\/[^/]+$/.test(event.rawPath));
  if (!onRoute) return false;
  const q = event?.queryStringParameters;
  if (q && typeof q === "object" && String(q[DEMO_QUERY] ?? "") === "1") return true;
  const raw = typeof event?.rawQueryString === "string" ? event.rawQueryString : "";
  return /(^|&)demo=1(&|$)/.test(raw);
}

/** The tenant opted in to public demo intake. Strict boolean, like `simulated`. */
export function demoEnabled(team) {
  return team?.demo_public === true;
}

/**
 * Best-effort E.164 (US). Accepts "(512) 555-0142", "5125550142", "+15125550142".
 * Rejects anything that is not +1 + NANP: area code and exchange must start
 * with 2-9; N11 exchanges (411, 911, …) and the 555 exchange are not reachable
 * mobiles. Returns null when invalid.
 */
export function normalizePhone(raw) {
  if (typeof raw !== "string") return null;
  let d = raw.replace(/[^\d+]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  d = d.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10) return null;
  if (!/^[2-9]\d{2}[2-9]\d{2}\d{4}$/.test(d)) return null;
  if (d.slice(3, 6) === "555" || /^[2-9]11$/.test(d.slice(3, 6))) return null;
  return `+1${d}`;
}

/** Letters, spaces, apostrophes, hyphens; collapsed; capped. null when nothing survives. */
export function sanitizeName(raw, max = DEMO_LIMITS.nameMax) {
  if (typeof raw !== "string") return null;
  const kept = raw.normalize("NFKC").replace(/[^\p{L} '\-]/gu, " ").replace(/\s+/g, " ").trim();
  if (!kept) return null;
  return kept.slice(0, max).trim() || null;
}

const collapse = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * Validate the demo page's JSON body. Returns
 *   { ok: true, phone, name, consentText, consentUrl }
 * | { ok: false, status: 400, error }      error is a stable machine code
 */
export function validateDemoRequest(body, { consentText = DEMO_CONSENT_TEXT } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "invalid_body" };
  const phone = normalizePhone(body.phone);
  if (!phone) return { ok: false, status: 400, error: "invalid_phone" };
  if (body.consent !== true) return { ok: false, status: 400, error: "consent_required" };
  if (collapse(body.consent_text) !== collapse(consentText)) return { ok: false, status: 400, error: "consent_text_mismatch" };
  const url = typeof body.consent_url === "string" ? body.consent_url.trim() : "";
  if (!/^https:\/\/[^\s/]+\/[^\s]*$/.test(url) || url.length > 512) return { ok: false, status: 400, error: "invalid_consent_url" };
  return { ok: true, phone, name: sanitizeName(body.name), consentText: collapse(consentText), consentUrl: url.split("#")[0] };
}

/** The tenant's listing for the demo, or the default. Both fields must be short strings. */
export function demoListing(team) {
  const l = team?.demo_listing;
  const okStr = (v) => typeof v === "string" && v.trim() !== "" && v.length <= 120;
  if (l && okStr(l.address) && okStr(l.price)) return { address: l.address.trim(), price: l.price.trim() };
  return { ...DEMO_LISTING };
}

/** Effective caps for a tenant: `demo_daily_cap` clamped into [min, max]. */
export function demoCaps(team, limits = DEMO_LIMITS) {
  const raw = Number(team?.demo_daily_cap);
  const tenantPerDay = Number.isFinite(raw) && raw > 0
    ? Math.min(limits.tenantPerDayMax, Math.max(limits.tenantPerDayMin, Math.floor(raw)))
    : limits.tenantPerDay;
  return { ipPerDay: limits.ipPerDay, tenantPerDay };
}

export function dayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function ipHash(ip) {
  return crypto.createHash("sha256").update(String(ip ?? "")).digest("hex").slice(0, 32);
}

/** Source IP as API Gateway HTTP API (payload v2) delivers it; "" when absent. */
export function sourceIp(event) {
  const ip = event?.requestContext?.http?.sourceIp;
  return typeof ip === "string" ? ip.trim() : "";
}

// ── Per-visitor token: the only key to the visitor's own record ───────────────
// Issued once at submit, stored HASHED on the cooldown row, kept by the page in
// the browser. A status read must present phone + token; the phone finds the
// row, the token proves it is the same visitor. No account, nothing to purge.
export function newDemoToken() {
  return crypto.randomBytes(24).toString("base64url");
}
export function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token ?? "")).digest("hex");
}
export function tokenMatches(token, storedHash) {
  if (typeof token !== "string" || typeof storedHash !== "string" || !token || !storedHash) return false;
  const a = Buffer.from(tokenHash(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** `{ action: "status", phone, token }` from the page's "my demo" card. */
export function isStatusAction(body) {
  return !!body && typeof body === "object" && body.action === "status";
}
export function validateStatusRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "invalid_body" };
  const phone = normalizePhone(body.phone);
  if (!phone) return { ok: false, status: 400, error: "invalid_phone" };
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { ok: false, status: 400, error: "invalid_token" };
  return { ok: true, phone, token };
}

/**
 * What the visitor may see of their own record: a whitelist of the LEAD row.
 * Nothing about the team, other leads, agents or the AI's internals leaks.
 */
export function statusView({ leadRow, cooldownRow, phone, nowMs = Date.now() }) {
  const q = leadRow?.qualification;
  return {
    ok: true,
    phone_last4:   String(phone).slice(-4),
    name:          leadRow?.name ?? cooldownRow?.name ?? null,
    status:        leadRow ? String(leadRow.routing_status ?? "PENDING") : "EXPIRED",
    is_hot:        leadRow?.is_hot === true,
    qualified_at:  leadRow?.qualified_at ?? null,
    qualification: q && typeof q === "object" && !Array.isArray(q) ? q : null,
    created_at:    leadRow?.created_at ?? cooldownRow?.started_at ?? null,
    expires_at:    cooldownRow?.expires_at ?? null,
    now:           new Date(nowMs).toISOString(),
  };
}

// ── DynamoDB parameter builders (master table, all rows TTL'd via expires_at) ─
export const demoKeys = {
  cooldown: (teamId, phone) => ({ PK: `DEMO#${teamId}#PHONE#${phone}`, SK: "COOLDOWN" }),
  ip:       (teamId, ip, nowMs) => ({ PK: `DEMO#${teamId}#IP#${ipHash(ip)}`, SK: `DAY#${dayKey(nowMs)}` }),
  tenant:   (teamId, nowMs) => ({ PK: `DEMO#${teamId}#DAY`, SK: `DAY#${dayKey(nowMs)}` }),
};

/** Conditional Put: fails when the number already started a demo in the window. */
export function cooldownPutParams(table, teamId, phone, nowMs = Date.now(), ttlS = DEMO_LIMITS.phoneCooldownS, extra = {}) {
  const { tokenHash: th = null, name = null } = extra;
  return {
    TableName: table,
    Item: {
      ...demoKeys.cooldown(teamId, phone),
      started_at: new Date(nowMs).toISOString(),
      expires_at: Math.floor(nowMs / 1000) + ttlS,
      ...(th ? { token_hash: th } : {}),
      ...(name ? { name } : {}),
    },
    ConditionExpression: "attribute_not_exists(PK)",
  };
}

/** Counter increment that fails once `max` sends were already counted today. */
export function counterUpdateParams(table, key, max, nowMs = Date.now(), ttlS = DEMO_LIMITS.counterTtlS) {
  return {
    TableName: table,
    Key: key,
    UpdateExpression: "ADD #c :one SET expires_at = :exp",
    ConditionExpression: "attribute_not_exists(#c) OR #c < :max",
    ExpressionAttributeNames: { "#c": "sends" },
    ExpressionAttributeValues: { ":one": 1, ":max": max, ":exp": Math.floor(nowMs / 1000) + ttlS },
  };
}

export function isConditionFailure(err) {
  return err?.name === "ConditionalCheckFailedException";
}

/** JSON response for the page; CORS headers come from API Gateway, not here. */
export function demoResponse(statusCode, body) {
  return { statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

/** Operator flag update (set_demo_public.mjs): one conditional UpdateItem with an audit entry. */
export function demoFlagUpdateParams({ table, teamId, enabled, dailyCap = null, listing = null, actor, reason, nowIso = new Date().toISOString() }) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  if (!actor || !reason) throw new Error("actor and reason are required");
  const audit = { at: nowIso, actor, reason, demo_public: enabled, demo_daily_cap: dailyCap, demo_listing: listing };
  const names = { "#dp": "demo_public", "#au": "demo_audit" };
  const values = { ":dp": enabled, ":entry": [audit], ":empty": [] };
  const sets = ["#dp = :dp", "#au = list_append(if_not_exists(#au, :empty), :entry)"];
  const removes = [];
  if (dailyCap != null) { names["#cap"] = "demo_daily_cap"; values[":cap"] = dailyCap; sets.push("#cap = :cap"); }
  else { names["#cap"] = "demo_daily_cap"; removes.push("#cap"); }
  if (listing) { names["#dl"] = "demo_listing"; values[":dl"] = listing; sets.push("#dl = :dl"); }
  return {
    TableName: table,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: `SET ${sets.join(", ")}` + (removes.length ? ` REMOVE ${removes.join(", ")}` : ""),
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ReturnValues: "ALL_NEW",
  };
}
