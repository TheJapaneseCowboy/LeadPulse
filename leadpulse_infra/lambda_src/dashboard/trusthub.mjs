/**
 * Twilio Trust Hub / A2P side effects for the registration flow. Every function
 * takes an injected `client` (a `twilio(...)` instance in production, a recorder
 * in tests) and is RESUMABLE: steps whose SID is already in `ids` are skipped,
 * so a Lambda that died mid-chain, or a resubmit after a rejection, continues
 * from where it stopped instead of creating duplicate Trust Hub objects.
 *
 * Decisions (which step is next) live in registration.mjs; this file only
 * executes them. Unit tests: tests/registration.test.mjs (fake client).
 */
import {
  businessInfoAttributes, representativeAttributes, addressParams, a2pCompanyType,
  campaignParams, messagingServiceParams, numberPurchaseParams, numberSearchPlan,
} from "./registration.mjs";

export class RegistrationError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = "RegistrationError"; this.code = code; Object.assign(this, extra); }
}

const isConflict = (err) => Number(err?.status) === 409 || /already/i.test(String(err?.message ?? ""));
const isGone     = (err) => Number(err?.status) === 404;
const fname      = (s) => String(s).slice(0, 64);

function evaluationReason(ev) {
  const failed = [];
  for (const r of ev?.results ?? []) {
    if (r?.passed === false) failed.push(r.friendly_name ?? r.requirement_friendly_name ?? r.object_type ?? "requirement");
    for (const f of r?.fields ?? []) if (f?.passed === false) failed.push(`${r.friendly_name ?? ""} ${f.friendly_name ?? f.object_field ?? ""}`.trim());
  }
  return failed.length ? `Not compliant: ${[...new Set(failed)].join("; ")}`.slice(0, 500) : "Not compliant (no detail from Twilio)";
}

/**
 * Secondary customer profile for the tenant under OUR primary ISV profile:
 * profile → business + representative end users → address + supporting document
 * → entity assignments (incl. the primary profile) → evaluation → pending-review.
 * On resubmit the existing end users are UPDATED with the new fields (the
 * documented path for a twilio-rejected profile) and the profile is re-submitted.
 */
export async function fileSecondaryProfile({ client, secret, policySid, teamId, fields, notifyEmail, ids = {}, log = () => {} }) {
  const out = { ...ids };
  try {
    const th = client.trusthub.v1;
    const resubmit = Boolean(out.customer_profile_sid);

    if (!out.customer_profile_sid) {
      const p = await th.customerProfiles.create({ friendlyName: fname(`${fields.business_name} ${teamId}`), email: notifyEmail, policySid });
      out.customer_profile_sid = p.sid;
      log({ event: "A2P_PROFILE_CREATED", teamId });
    }
    if (!out.business_end_user_sid) {
      const eu = await th.endUsers.create({ friendlyName: fname(`${fields.business_name} business`), type: "customer_profile_business_information", attributes: businessInfoAttributes(fields) });
      out.business_end_user_sid = eu.sid;
    } else if (resubmit) {
      await th.endUsers(out.business_end_user_sid).update({ attributes: businessInfoAttributes(fields) });
    }
    if (!out.rep_end_user_sid) {
      const eu = await th.endUsers.create({ friendlyName: fname(`${fields.rep_first_name} ${fields.rep_last_name}`), type: "authorized_representative_1", attributes: representativeAttributes(fields) });
      out.rep_end_user_sid = eu.sid;
    } else if (resubmit) {
      await th.endUsers(out.rep_end_user_sid).update({ attributes: representativeAttributes(fields) });
    }
    if (!out.address_sid) {
      const a = await client.addresses.create(addressParams(fields));
      out.address_sid = a.sid;
    }
    if (!out.document_sid) {
      const d = await th.supportingDocuments.create({ friendlyName: "Business address", type: "customer_profile_address", attributes: { address_sids: out.address_sid } });
      out.document_sid = d.sid;
    }
    if (!out.profile_assigned) {
      const assign = th.customerProfiles(out.customer_profile_sid).customerProfilesEntityAssignments;
      for (const objectSid of [out.business_end_user_sid, out.rep_end_user_sid, secret.primary_profile_sid, out.document_sid]) {
        try { await assign.create({ objectSid }); }
        catch (err) { if (!isConflict(err)) throw err; }
      }
      out.profile_assigned = true;
    }
    const ev = await th.customerProfiles(out.customer_profile_sid).customerProfilesEvaluations.create({ policySid });
    if (ev.status !== "compliant") throw new RegistrationError("profile_noncompliant", evaluationReason(ev), { status: 400 });
    await th.customerProfiles(out.customer_profile_sid).update({ status: "pending-review" });
    log({ event: "A2P_PROFILE_SUBMITTED", teamId, resubmit });
    return out;
  } catch (err) { err.ids = out; throw err; } // partial progress rides on the error: the retry resumes
}

/** Re-submit an already-built profile left in `draft` (crash between evaluation and submit). */
export async function submitProfile({ client, policySid, ids }) {
  const th = client.trusthub.v1;
  const ev = await th.customerProfiles(ids.customer_profile_sid).customerProfilesEvaluations.create({ policySid });
  if (ev.status !== "compliant") throw new RegistrationError("profile_noncompliant", evaluationReason(ev), { status: 400 });
  await th.customerProfiles(ids.customer_profile_sid).update({ status: "pending-review" });
}

/**
 * A2P trust product (messaging profile) + TCR brand. The trust product is normally
 * approved automatically within minutes; if it is still pending the call returns
 * `waiting: "trust_product"` and the poller tries again next tick. A brand that
 * exists but FAILED (resubmit after an EIN mismatch) is re-registered via update.
 */
export async function fileA2PBrand({ client, secret, policySid, teamId, fields, notifyEmail, ids = {}, reregister = false, mock = false, log = () => {} }) {
  const out = { ...ids };
  try {
    const th = client.trusthub.v1;

    if (!out.trust_product_sid) {
      const tp = await th.trustProducts.create({ friendlyName: fname(`${fields.business_name} A2P`), email: notifyEmail, policySid });
      out.trust_product_sid = tp.sid;
    }
    if (!out.a2p_end_user_sid) {
      const eu = await th.endUsers.create({ friendlyName: fname(`${fields.business_name} A2P profile`), type: "us_a2p_messaging_profile_information", attributes: { company_type: a2pCompanyType(fields.business_type, secret.a2p_company_type) } });
      out.a2p_end_user_sid = eu.sid;
    }
    if (!out.trust_assigned) {
      const assign = th.trustProducts(out.trust_product_sid).trustProductsEntityAssignments;
      for (const objectSid of [out.a2p_end_user_sid, out.customer_profile_sid]) {
        try { await assign.create({ objectSid }); }
        catch (err) { if (!isConflict(err)) throw err; }
      }
      out.trust_assigned = true;
    }
    if (!out.trust_submitted) {
      const ev = await th.trustProducts(out.trust_product_sid).trustProductsEvaluations.create({ policySid });
      if (ev.status !== "compliant") throw new RegistrationError("trust_product_noncompliant", evaluationReason(ev), { status: 400 });
      await th.trustProducts(out.trust_product_sid).update({ status: "pending-review" });
      out.trust_submitted = true;
    }
    const tp = await th.trustProducts(out.trust_product_sid).fetch();
    if (tp.status === "twilio-rejected") throw new RegistrationError("trust_product_rejected", `A2P messaging profile rejected: ${(tp.errors ?? []).map((e) => e?.message ?? e?.failure_reason).filter(Boolean).join("; ") || "no detail"}`, { status: 400 });
    if (tp.status !== "twilio-approved") { log({ event: "A2P_TRUST_PRODUCT_PENDING", teamId, status: tp.status }); return { ids: out, waiting: "trust_product" }; }

    if (!out.brand_sid) {
      const params = { customerProfileBundleSid: out.customer_profile_sid, a2PProfileBundleSid: out.trust_product_sid, brandType: "STANDARD" };
      if (mock) params.mock = true;
      const b = await client.messaging.v1.brandRegistrations.create(params);
      out.brand_sid = b.sid;
      log({ event: "A2P_BRAND_CREATED", teamId, status: b.status });
    } else if (reregister) {
      const b = await client.messaging.v1.brandRegistrations(out.brand_sid).update();
      log({ event: "A2P_BRAND_REREGISTERED", teamId, status: b.status });
    }
    return { ids: out, waiting: null };
  } catch (err) { err.ids = out; throw err; } // partial progress rides on the error: the retry resumes
}

/** Per-tenant messaging service + campaign under the approved brand. A FAILED campaign is deleted and recreated. */
export async function fileCampaign({ client, secret, teamId, fields, ids = {}, recreate = false, mock = false, log = () => {} }) {
  const out = { ...ids };
  try {
    const msg = client.messaging.v1;
    if (!out.messaging_service_sid) {
      const s = await msg.services.create(messagingServiceParams({ teamId, fields }));
      out.messaging_service_sid = s.sid;
    }
    if (out.campaign_sid && recreate) {
      try { await msg.services(out.messaging_service_sid).usAppToPerson(out.campaign_sid).remove(); }
      catch (err) { if (!isGone(err)) throw err; }
      delete out.campaign_sid;
    }
    if (!out.campaign_sid) {
      const params = campaignParams({ fields, brandSid: out.brand_sid, aiName: secret.ai_display_name, usecase: secret.campaign_usecase || undefined, mock });
      const c = await msg.services(out.messaging_service_sid).usAppToPerson.create(params);
      out.campaign_sid = c.sid;
      log({ event: "A2P_CAMPAIGN_CREATED", teamId, status: c.campaignStatus });
    }
    return out;
  } catch (err) { err.ids = out; throw err; } // partial progress rides on the error: the retry resumes
}

/**
 * Move the tenant's number onto its own (now registered) messaging service.
 * Best-effort detach from the shared platform service it was parked on at checkout.
 */
export async function attachNumber({ client, secret, team, messagingServiceSid, log = () => {} }) {
  if (!team?.twilio_number_sid) throw new RegistrationError("no_number", "team has no Twilio number to attach", { status: 409 });
  const msg = client.messaging.v1;
  if (secret.messaging_service_sid && secret.messaging_service_sid !== messagingServiceSid) {
    try { await msg.services(secret.messaging_service_sid).phoneNumbers(team.twilio_number_sid).remove(); }
    catch (err) { if (!isGone(err)) throw err; }
  }
  try { await msg.services(messagingServiceSid).phoneNumbers.create({ phoneNumberSid: team.twilio_number_sid }); }
  catch (err) { if (!isConflict(err)) throw err; }
  log({ event: "A2P_NUMBER_ATTACHED", teamId: team.team_id, service: messagingServiceSid });
}

/**
 * Buy a local number near the representative (area code → state → any US local),
 * webhooks pointed at this environment's ingest/voice routes. Parked on the shared
 * platform messaging service when one is configured (today's checkout behaviour),
 * moved to the tenant's own service once its campaign is verified.
 * Returns { phoneNumber, sid } or null when Twilio has nothing available.
 */
export async function purchaseNumber({ client, secret, fields, smsUrl, voiceUrl = null, log = () => {} }) {
  for (const opts of numberSearchPlan({ repPhone: fields.rep_phone, state: fields.state })) {
    const [avail] = await client.availablePhoneNumbers("US").local.list(opts);
    if (!avail) continue;
    const bought = await client.incomingPhoneNumbers.create(numberPurchaseParams(avail.phoneNumber, smsUrl, voiceUrl));
    if (secret.messaging_service_sid) {
      try { await client.messaging.v1.services(secret.messaging_service_sid).phoneNumbers.create({ phoneNumberSid: bought.sid }); }
      catch (err) { log({ level: "WARN", event: "A2P_PARK_ON_SHARED_FAILED", error: err.message }); }
    }
    log({ event: "TWILIO_NUMBER_PROVISIONED", search: Object.keys(opts).filter((k) => k !== "smsEnabled" && k !== "limit"), last4: bought.phoneNumber.slice(-4) });
    return { phoneNumber: bought.phoneNumber, sid: bought.sid };
  }
  return null;
}

/** What Twilio reports for the object the current stage waits on. */
export async function fetchRemote({ client, item }) {
  const ids = item.twilio ?? {};
  switch (item.stage) {
    case "profile": {
      if (!ids.customer_profile_sid) return {};
      const p = await client.trusthub.v1.customerProfiles(ids.customer_profile_sid).fetch();
      return { profile: { status: p.status, errors: p.errors ?? [] } };
    }
    case "brand": {
      if (!ids.brand_sid) return {};
      const b = await client.messaging.v1.brandRegistrations(ids.brand_sid).fetch();
      return { brand: { status: b.status, identityStatus: b.identityStatus ?? null, failureReason: b.failureReason ?? null, errors: b.errors ?? [] } };
    }
    case "campaign": {
      if (!ids.campaign_sid || !ids.messaging_service_sid) return {};
      const c = await client.messaging.v1.services(ids.messaging_service_sid).usAppToPerson(ids.campaign_sid).fetch();
      return { campaign: { campaignStatus: c.campaignStatus, errors: c.errors ?? [] } };
    }
    default: return {};
  }
}
