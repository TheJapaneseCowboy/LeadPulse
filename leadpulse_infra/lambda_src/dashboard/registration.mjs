/**
 * A2P 10DLC business texting registration — PURE module (node builtins only,
 * unit-tested in tests/registration.test.mjs). Every DynamoDB item, every
 * Twilio request body and every state transition the dashboard handler and the
 * 15-minute poller use is built or decided here; trusthub.mjs performs the
 * Twilio calls with an injected client; index.mjs wires both.
 *
 * Flow (Twilio ISV path, one brand per tenant under the tenant's own EIN):
 *
 *   broker submits form ─▶ secondary customer profile (Trust Hub)      stage=profile
 *     poller: profile twilio-approved ─▶ A2P trust product + brand (TCR) stage=brand
 *     poller: brand APPROVED ─▶ messaging service + campaign             stage=campaign
 *     poller: campaign VERIFIED ─▶ number moved onto the service          stage=done, status=live
 *   any registry rejection ─▶ status=rejected with the registry's reason; broker fixes
 *   the field and resubmits (same profile, re-registered brand, re-created campaign).
 *
 * Account independence: nothing here knows an account id. The handler reads the
 * ENV-SCOPED Twilio secret (prod leadpulse/twilio/main, dev leadpulse/dev/twilio/main)
 * for credentials, the ISV primary profile SID and optional policy overrides, so
 * a separate prod Twilio account later is a secret value change, not a code change.
 *
 * Verified against Twilio's published API reference / SDK 6.1.2 typings:
 *   customer profile create {friendlyName,email,policySid}; end user types
 *   customer_profile_business_information + authorized_representative_1 and their
 *   attribute names and enums; supporting document customer_profile_address;
 *   entity assignments; evaluations; status values; brand/campaign create params
 *   and status enums. NOT verified (Twilio docs unreachable from this session):
 *   the A2P Messaging policy SID default and the us_a2p_messaging_profile_information
 *   attribute `company_type` — both overridable from the secret (a2p_policy_sid,
 *   a2p_company_type) and the policy SID is also looked up by name at runtime.
 */

export const REGISTRATION_SK = "REGISTRATION";
export const PENDING_GSI_PK  = "REGISTRATION#PENDING"; // lead-status-index: one Query finds every in-review tenant

export const STATUS = Object.freeze({ DRAFT: "draft", IN_REVIEW: "in_review", REJECTED: "rejected", LIVE: "live", ERROR: "error" });
export const STAGE  = Object.freeze({ PROFILE: "profile", BRAND: "brand", CAMPAIGN: "campaign", NUMBER: "number", DONE: "done" });

/** Form value → Twilio `business_type` enum (customer_profile_business_information). */
export const BUSINESS_TYPES = Object.freeze({
  llc:             "Limited Liability Corporation",
  corporation:     "Corporation",
  partnership:     "Partnership",
  non_profit:      "Non-profit Corporation",
  co_op:           "Co-operative",
  sole_proprietor: "Sole Proprietorship",
});
/** Twilio `job_position` enum (authorized_representative_1). */
export const JOB_POSITIONS = Object.freeze(["Director", "GM", "VP", "CEO", "CFO", "General Counsel", "Other"]);
export const US_STATES = Object.freeze([
  "AL","AK","AZ","AR","CA","CO","CT","DE","DC","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO",
  "MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY",
]);
export const BUSINESS_INDUSTRY = "REAL_ESTATE";

/** Trust Hub policy SIDs. secondary_profile is from Twilio's ISV guide; a2p_messaging is from recall (see header). */
export const DEFAULT_POLICY_SIDS = Object.freeze({
  secondary_profile: "RNdfbf3fae0e1107f8aded0e7cead80bf5",
  a2p_messaging:     "RNb0d4771c2c98518d916a3d4cd70a8f8b",
});
export const DEFAULT_CAMPAIGN_USECASE = "LOW_VOLUME"; // mixed, low volume: enough for a 3-10 agent team; override: secret.campaign_usecase

// ── Field validation ─────────────────────────────────────────────────────────
const EIN_RE   = /^(\d{2})-?(\d{7})$/;
const ZIP_RE   = /^\d{5}(-\d{4})?$/;
const URL_RE   = /^https?:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\/\S*)?$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const E164_RE  = /^\+1[2-9]\d{9}$/;

const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());

/** Mirrors roster.mjs toE164 (dashboard zip has both files; kept local so this module stays dependency-free). */
export function toE164(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  d = d.replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d ? "+" + d : "";
}

export function normalizeEin(raw) {
  const m = EIN_RE.exec(str(raw).replace(/\s/g, ""));
  return m ? `${m[1]}-${m[2]}` : null;
}

// [field, required, check(value) → normalized | undefined (invalid)]
const TEXT_FIELDS = [
  ["business_name",   true,  (v) => (v.length >= 2 && v.length <= 255 ? v : undefined)],
  ["business_type",   true,  (v) => (Object.hasOwn(BUSINESS_TYPES, v) ? v : undefined)],
  ["ein",             false, (v) => normalizeEin(v) ?? undefined],
  ["website_url",     true,  (v) => (URL_RE.test(v) && v.length <= 255 ? v : undefined)],
  ["license_number",  false, (v) => (v.length <= 40 ? v : undefined)],
  ["street",          true,  (v) => (v.length >= 3 && v.length <= 100 ? v : undefined)],
  ["street2",         false, (v) => (v.length <= 100 ? v : undefined)],
  ["city",            true,  (v) => (v.length >= 2 && v.length <= 60 ? v : undefined)],
  ["state",           true,  (v) => (US_STATES.includes(v.toUpperCase()) ? v.toUpperCase() : undefined)],
  ["postal_code",     true,  (v) => (ZIP_RE.test(v) ? v : undefined)],
  ["rep_first_name",  true,  (v) => (v.length >= 1 && v.length <= 60 ? v : undefined)],
  ["rep_last_name",   true,  (v) => (v.length >= 1 && v.length <= 60 ? v : undefined)],
  ["rep_email",       true,  (v) => (EMAIL_RE.test(v) && v.length <= 254 ? v.toLowerCase() : undefined)],
  ["rep_phone",       true,  (v) => (E164_RE.test(toE164(v)) ? toE164(v) : undefined)],
  ["rep_title",       true,  (v) => (v.length >= 2 && v.length <= 60 ? v : undefined)],
  ["rep_job_position",true,  (v) => (JOB_POSITIONS.includes(v) ? v : undefined)],
  ["signature_name",  true,  (v) => (v.length >= 2 && v.length <= 121 ? v : undefined)],
];
const BOOL_FIELDS = ["consent_attested", "no_purchased_lists", "terms_accepted"];
export const FORM_FIELDS = Object.freeze([...TEXT_FIELDS.map(([f]) => f), ...BOOL_FIELDS]);

const squash = (s) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Validate the form. `partial: true` (save draft) accepts missing fields but
 * still rejects malformed present ones. Full validation (submit) additionally
 * requires every field, an EIN for every type except sole proprietor, all three
 * attestations, and a typed signature matching the representative's name.
 * Sole proprietor registrations are refused for automation (Twilio's path needs
 * a carrier OTP to the owner's mobile; filed by hand on request).
 */
export function validateRegistrationForm(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "fields object required", field: null };
  const fields = {};
  for (const [name, required, check] of TEXT_FIELDS) {
    const v = str(body[name]);
    if (!v) {
      if (required && !partial) return { ok: false, error: `${name} is required`, field: name };
      continue;
    }
    const norm = check(v);
    if (norm === undefined) return { ok: false, error: `${name} is invalid`, field: name };
    fields[name] = norm;
  }
  for (const name of BOOL_FIELDS) {
    if (body[name] === undefined || body[name] === null) { if (!partial) return { ok: false, error: `${name} must be accepted`, field: name }; continue; }
    if (typeof body[name] !== "boolean") return { ok: false, error: `${name} must be true or false`, field: name };
    fields[name] = body[name];
  }
  if (partial) return { ok: true, fields };

  if (fields.business_type === "sole_proprietor") return { ok: false, error: "sole_proprietor_not_automated", field: "business_type" };
  if (!fields.ein) return { ok: false, error: "ein is required", field: "ein" };
  for (const name of BOOL_FIELDS) if (fields[name] !== true) return { ok: false, error: `${name} must be accepted`, field: name };
  if (squash(fields.signature_name) !== squash(`${fields.rep_first_name} ${fields.rep_last_name}`))
    return { ok: false, error: "signature_name must match the representative's name", field: "signature_name" };
  return { ok: true, fields };
}

// ── Twilio request bodies (verified attribute names / enums) ─────────────────
export function businessInfoAttributes(f) {
  const a = {
    business_name:                    f.business_name,
    business_type:                    BUSINESS_TYPES[f.business_type],
    business_industry:                BUSINESS_INDUSTRY,
    business_registration_identifier: "EIN",
    business_registration_number:     f.ein,
    business_identity:                "direct_customer",
    business_regions_of_operation:    "USA_AND_CANADA",
    website_url:                      f.website_url,
  };
  return a;
}
export function representativeAttributes(f) {
  return {
    first_name:     f.rep_first_name,
    last_name:      f.rep_last_name,
    email:          f.rep_email,
    phone_number:   f.rep_phone,
    business_title: f.rep_title,
    job_position:   f.rep_job_position,
  };
}
export function addressParams(f) {
  return {
    customerName: f.business_name.slice(0, 64),
    street:       f.street2 ? `${f.street}, ${f.street2}` : f.street,
    city:         f.city,
    region:       f.state,
    postalCode:   f.postal_code,
    isoCountry:   "US",
    friendlyName: "Business address",
  };
}
/** us_a2p_messaging_profile_information.company_type (from recall; override secret.a2p_company_type). */
export function a2pCompanyType(businessType, override = null) {
  if (override) return override;
  return businessType === "non_profit" ? "non-profit" : "private";
}

const LIMITS = { description: [40, 4096], messageFlow: [40, 2048], sample: [20, 1024], samples: [2, 5], reply: [20, 320] };
const within = (s, [lo, hi]) => typeof s === "string" && s.length >= lo && s.length <= hi;

/** The campaign body carriers review. Throws when any field is outside Twilio's documented bounds. */
export function campaignParams({ fields, brandSid, aiName = "our assistant", usecase = DEFAULT_CAMPAIGN_USECASE, mock = false } = {}) {
  if (!brandSid) throw new Error("brandSid required");
  const b = fields.business_name;
  const site = fields.website_url;
  const params = {
    brandRegistrationSid: brandSid,
    description:
      `Lead follow-up and appointment scheduling for inbound real estate inquiries received by ${b}. ` +
      `A prospective buyer or seller submits a web, listing portal or advertisement inquiry and receives a reply from ${b}'s assistant ` +
      `to confirm their request, answer questions about the property and schedule a showing or call with a licensed agent. ` +
      `Messages are conversational replies to the consumer's own inquiry; no bulk or promotional blasts.`,
    messageFlow:
      `Consumers opt in by submitting an inquiry form on ${b}'s website (${site}) or on a listing portal or advertisement ` +
      `(Zillow, Realtor.com, Facebook listing ad) whose form discloses that they will receive text messages from ${b} at the number provided. ` +
      `The first text identifies ${b}, states that message and data rates may apply, and explains that replying STOP ends messages. ` +
      `Opt-outs are honored immediately and logged.`,
    messageSamples: [
      `Hi Sam, this is ${aiName} with ${b} about the home you asked about on ${site}. Are you still interested in a showing this week? Reply STOP to opt out. Msg & data rates may apply.`,
      `Thanks, Sam. I have Tuesday at 5:30 PM or Wednesday at 10:00 AM open with one of our agents at ${b}. Which works better for you?`,
      `You're confirmed for Tuesday at 5:30 PM with Alex from ${b}. Alex will call you at ${fields.rep_phone} if anything changes. Reply STOP to opt out.`,
    ],
    usAppToPersonUsecase: usecase,
    hasEmbeddedLinks:     true,  // first text may carry the listing URL; sample 1 shows the website
    hasEmbeddedPhone:     true,  // confirmations may carry a call-back number; sample 3 shows one
    subscriberOptIn:      true,
    ageGated:             false,
    directLending:        false,
    optOutMessage: `You have been unsubscribed from ${b} and will receive no further messages. Reply START to opt back in.`,
    helpMessage:   `${b}: reply with your question and an agent will get back to you, or email ${fields.rep_email}. Reply STOP to unsubscribe.`,
  };
  if (mock) params.mock = true;
  if (!within(params.description, LIMITS.description)) throw new Error("campaign description out of bounds");
  if (!within(params.messageFlow, LIMITS.messageFlow)) throw new Error("campaign messageFlow out of bounds");
  if (params.messageSamples.length < LIMITS.samples[0] || params.messageSamples.length > LIMITS.samples[1]) throw new Error("campaign needs 2 to 5 samples");
  for (const s of params.messageSamples) if (!within(s, LIMITS.sample)) throw new Error("campaign sample out of bounds");
  for (const k of ["optOutMessage", "helpMessage"]) if (!within(params[k], LIMITS.reply)) throw new Error(`campaign ${k} out of bounds`);
  return params;
}

/** Messaging service per tenant. Inbound stays on the number's own webhook (ingest resolves the tenant from the To number). */
export function messagingServiceParams({ teamId, fields }) {
  return { friendlyName: `${fields.business_name} ${teamId}`.slice(0, 64), useInboundWebhookOnNumber: true };
}

/** Same shape stripe_webhook/numbers.mjs builds (copied: the dashboard zip cannot import across Lambda dirs). */
export function numberPurchaseParams(phoneNumber, smsUrl, voiceUrl = null) {
  const params = { phoneNumber, smsMethod: "POST", smsUrl };
  if (voiceUrl) { params.voiceMethod = "POST"; params.voiceUrl = voiceUrl; }
  return params;
}

/** Local-number searches in preference order: the representative's area code, then their state, then any US local number. */
export function numberSearchPlan({ repPhone, state } = {}) {
  const plan = [];
  const e = toE164(repPhone);
  if (E164_RE.test(e)) plan.push({ areaCode: Number(e.slice(2, 5)), smsEnabled: true, limit: 1 });
  if (state && US_STATES.includes(String(state).toUpperCase())) plan.push({ inRegion: String(state).toUpperCase(), smsEnabled: true, limit: 1 });
  plan.push({ smsEnabled: true, limit: 1 });
  return plan;
}

/** Policy SIDs: explicit secret overrides win; else match Twilio's policy list by name; else the documented defaults. */
export function pickPolicySids(policies = [], overrides = {}) {
  const byName = (re, prefer = null) => {
    const hits = (policies ?? []).filter((p) => re.test(String(p?.friendlyName ?? p?.friendly_name ?? "")));
    if (!hits.length) return null;
    return (prefer && hits.find((p) => prefer.test(String(p.friendlyName ?? p.friendly_name)))) ?? hits[0];
  };
  const sec = overrides.secondary_profile_policy_sid || byName(/secondary customer profile/i, /business/i)?.sid || DEFAULT_POLICY_SIDS.secondary_profile;
  const a2p = overrides.a2p_policy_sid || byName(/a2p messaging/i, /local/i)?.sid || DEFAULT_POLICY_SIDS.a2p_messaging;
  return { secondary_profile: sec, a2p_messaging: a2p };
}

/** Secret keys the registration needs. Returns the missing ones (empty = configured). */
export function missingSecretKeys(secret) {
  const need = ["accountSid", "apiKeySid", "apiKeySecret", "primary_profile_sid"];
  return need.filter((k) => !secret || typeof secret[k] !== "string" || !secret[k] || secret[k] === "REPLACE_ME");
}

// ── Twilio error classification ──────────────────────────────────────────────
/** Twilio RestException carries status + code. 429 / 5xx / no status = transient (poller retries); other 4xx = ours. */
export function classifyTwilioError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? NaN);
  const transient = Number.isNaN(status) || status === 429 || status >= 500;
  return { transient, status: Number.isNaN(status) ? null : status, code: err?.code ?? null, message: String(err?.message ?? err ?? "unknown error").slice(0, 500) };
}

/** First human-readable reason out of a Twilio errors[] array (profile, brand and campaign shapes differ). */
export function rejectionReason(errors, fallback = "The registry did not accept the submission.") {
  const list = Array.isArray(errors) ? errors : [];
  for (const e of list) {
    const m = e?.failure_reason ?? e?.description ?? e?.message ?? e?.error_message;
    if (m) return String(m).slice(0, 500);
  }
  return fallback;
}

// ── Items ────────────────────────────────────────────────────────────────────
const HISTORY_MAX = 25;
function pushHistory(history, at, event, detail) {
  const h = Array.isArray(history) ? history.slice(-(HISTORY_MAX - 1)) : [];
  const e = { at, event };
  if (detail) e.detail = String(detail).slice(0, 300);
  h.push(e);
  return h;
}
function withPendingKeys(item) {
  if (item.status === STATUS.IN_REVIEW) { item.gsi1pk = PENDING_GSI_PK; item.gsi1sk = item.team_id; }
  else { delete item.gsi1pk; delete item.gsi1sk; }
  return item;
}

/** Save draft: fields only; never touches Twilio ids, signature or status beyond draft/rejected/error. */
export function draftItem({ teamId, fields, previous = null, nowMs = Date.now() } = {}) {
  if (!teamId) throw new Error("teamId required");
  if (previous && (previous.status === STATUS.IN_REVIEW || previous.status === STATUS.LIVE)) throw new Error(`cannot edit a registration that is ${previous.status}`);
  const item = {
    ...(previous ?? {}),
    PK: `TEAM#${teamId}`, SK: REGISTRATION_SK, team_id: teamId,
    fields: { ...(previous?.fields ?? {}), ...fields },
    status: previous?.status === STATUS.REJECTED || previous?.status === STATUS.ERROR ? previous.status : STATUS.DRAFT,
    stage: previous?.stage ?? null,
    created_at: previous?.created_at ?? nowMs,
    updated_at: nowMs,
    history: pushHistory(previous?.history, nowMs, "draft_saved"),
  };
  return withPendingKeys(item);
}

/** Submit / resubmit: in_review at stage profile, signature recorded, Twilio ids carried forward for resumption. */
export function submittedItem({ teamId, fields, previous = null, nowMs = Date.now(), signature = null } = {}) {
  if (!teamId) throw new Error("teamId required");
  if (!signature?.name) throw new Error("signature required");
  if (previous && (previous.status === STATUS.IN_REVIEW || previous.status === STATUS.LIVE)) throw new Error(`cannot submit a registration that is ${previous.status}`);
  const resubmitOf = previous?.rejection ? { source: previous.rejection.source, at: previous.rejection.at } : previous?.resubmit_of ?? null;
  const item = {
    PK: `TEAM#${teamId}`, SK: REGISTRATION_SK, team_id: teamId,
    fields,
    status: STATUS.IN_REVIEW,
    stage: STAGE.PROFILE,
    twilio: { ...(previous?.twilio ?? {}) },
    signature: { name: signature.name, at: nowMs, ip: signature.ip ?? null, user_agent: String(signature.userAgent ?? "").slice(0, 200) || null },
    submitted_at: nowMs,
    created_at: previous?.created_at ?? nowMs,
    updated_at: nowMs,
    submit_count: (previous?.submit_count ?? 0) + 1,
    history: pushHistory(previous?.history, nowMs, previous?.status === STATUS.REJECTED ? "resubmitted" : "submitted"),
  };
  if (resubmitOf) item.resubmit_of = resubmitOf;
  return withPendingKeys(item);
}

/** Apply a state transition (from nextStep or a Twilio failure) and return the new item. */
export function applyTransition(item, t, nowMs = Date.now()) {
  const out = { ...item, twilio: { ...(item.twilio ?? {}), ...(t.twilio ?? {}) }, updated_at: nowMs, last_checked_at: nowMs };
  delete out.last_error;
  switch (t.type) {
    case "wait":
      if (t.stage) out.stage = t.stage;
      if (t.note) out.last_error = { message: String(t.note).slice(0, 300), at: nowMs, transient: true };
      break;
    case "stage":
      out.stage = t.stage;
      out.history = pushHistory(item.history, nowMs, `stage_${t.stage}`, t.detail);
      break;
    case "live":
      out.status = STATUS.LIVE; out.stage = STAGE.DONE; out.live_at = nowMs;
      delete out.rejection; delete out.resubmit_of;
      out.history = pushHistory(item.history, nowMs, "live");
      break;
    case "reject":
      out.status = STATUS.REJECTED;
      out.rejection = { source: t.source, reason: String(t.reason ?? "").slice(0, 500), at: nowMs };
      out.history = pushHistory(item.history, nowMs, `rejected_${t.source}`, t.reason);
      break;
    case "error":
      out.status = STATUS.ERROR;
      out.error = { message: String(t.message ?? "").slice(0, 500), at: nowMs, status: t.status ?? null, code: t.code ?? null };
      out.history = pushHistory(item.history, nowMs, "error", t.message);
      break;
    case "transient":
      out.last_error = { message: String(t.message ?? "").slice(0, 300), at: nowMs, transient: true };
      break;
    default:
      throw new Error(`unknown transition ${t.type}`);
  }
  return withPendingKeys(out);
}

// ── State machine ────────────────────────────────────────────────────────────
const PROFILE_PENDING = new Set(["pending-review", "in-review"]);
const BRAND_PENDING   = new Set(["PENDING", "IN_REVIEW"]);
const BRAND_DEAD      = new Set(["FAILED", "SUSPENDED", "DELETION_PENDING", "DELETION_FAILED"]);
const BRAND_IDENTITY_OK = new Set(["SELF_DECLARED", "VERIFIED", "VETTED_VERIFIED"]);
const CAMPAIGN_PENDING  = new Set(["PENDING", "IN_PROGRESS"]);

/**
 * Decide the poller's next action from the stored item and what Twilio reports
 * for the current stage. Pure: no I/O. `remote` carries only the stage's object.
 *   { action: "wait" | "submit_profile" | "create_brand" | "create_campaign" | "attach_number" | "reject" | "none", ... }
 */
export function nextStep({ item, remote = {} } = {}) {
  if (!item || item.status !== STATUS.IN_REVIEW) return { action: "none" };
  switch (item.stage) {
    case STAGE.PROFILE: {
      const p = remote.profile;
      if (!p) return { action: "wait", note: "profile not fetched" };
      if (p.status === "draft") return { action: "submit_profile" };
      if (PROFILE_PENDING.has(p.status)) return { action: "wait" };
      if (p.status === "twilio-rejected") return { action: "reject", source: "profile", reason: rejectionReason(p.errors, "Twilio rejected the business profile.") };
      if (p.status === "twilio-approved") return { action: "create_brand" };
      return { action: "wait", note: `unknown profile status ${p.status}` };
    }
    case STAGE.BRAND: {
      const b = remote.brand;
      if (!b) return { action: "create_brand" }; // brand not created yet (trust product was still pending)
      if (BRAND_PENDING.has(b.status)) return { action: "wait" };
      if (BRAND_DEAD.has(b.status)) return { action: "reject", source: "brand", reason: b.failureReason || rejectionReason(b.errors, "The registry rejected the brand.") };
      if (b.status === "APPROVED") {
        if (b.identityStatus && !BRAND_IDENTITY_OK.has(b.identityStatus))
          return { action: "reject", source: "brand", reason: "The registry could not match the legal business name to the EIN on file with the IRS. Enter the name exactly as on your IRS letter (CP-575 or 147C) and resubmit." };
        return { action: "create_campaign" };
      }
      return { action: "wait", note: `unknown brand status ${b.status}` };
    }
    case STAGE.CAMPAIGN: {
      const c = remote.campaign;
      if (!c) return { action: "create_campaign" };
      if (CAMPAIGN_PENDING.has(c.campaignStatus)) return { action: "wait" };
      if (c.campaignStatus === "FAILED") return { action: "reject", source: "campaign", reason: rejectionReason(c.errors, "Carriers rejected the campaign.") };
      if (c.campaignStatus === "VERIFIED") return { action: "attach_number" };
      return { action: "wait", note: `unknown campaign status ${c.campaignStatus}` };
    }
    case STAGE.NUMBER: return { action: "attach_number" };
    case STAGE.DONE:   return { action: "none" };
    default:           return { action: "wait", note: `unknown stage ${item.stage}` };
  }
}

// ── Public views ─────────────────────────────────────────────────────────────
export function maskEin(ein) {
  const n = normalizeEin(ein);
  return n ? `••-•••${n.slice(-4)}` : null;
}

/** What the dashboard sees. EIN masked once filed; Twilio ids and raw errors stay server-side. */
export function publicRegistration(item, { team = null } = {}) {
  if (!item) return null;
  const filed = item.status === STATUS.IN_REVIEW || item.status === STATUS.LIVE;
  const fields = { ...(item.fields ?? {}) };
  if (filed && fields.ein) fields.ein = maskEin(fields.ein);
  return {
    status:       item.status,
    stage:        item.stage ?? null,
    fields,
    submitted_at: item.submitted_at ?? null,
    updated_at:   item.updated_at ?? null,
    live_at:      item.live_at ?? null,
    submit_count: item.submit_count ?? 0,
    signature:    item.signature ? { name: item.signature.name, at: item.signature.at } : null,
    rejection:    item.rejection ? { source: item.rejection.source, reason: item.rejection.reason, at: item.rejection.at } : null,
    error:        item.error ? { message: item.error.message, at: item.error.at } : null,
    history:      (item.history ?? []).map(({ at, event }) => ({ at, event })),
    twilio_number: team?.twilio_number ?? null,
  };
}

/** Pre-filled values for an empty form, from what the team already told us. */
export function prefillFromTeam(team, claims = {}) {
  const name = String(team?.broker_name ?? "").trim();
  const [first = "", ...rest] = name.split(/\s+/);
  return {
    business_name:  team?.brokerage_name ?? "",
    rep_first_name: first,
    rep_last_name:  rest.join(" "),
    rep_email:      claims?.email ?? "",
    rep_title:      "Broker / Owner",
  };
}
