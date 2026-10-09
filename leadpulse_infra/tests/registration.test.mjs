import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  REGISTRATION_SK, PENDING_GSI_PK, STATUS, STAGE, BUSINESS_TYPES, JOB_POSITIONS, DEFAULT_POLICY_SIDS,
  validateRegistrationForm, normalizeEin, toE164, businessInfoAttributes, representativeAttributes, addressParams,
  a2pCompanyType, campaignParams, messagingServiceParams, numberPurchaseParams, numberSearchPlan, pickPolicySids,
  missingSecretKeys, classifyTwilioError, rejectionReason, draftItem, submittedItem, applyTransition, nextStep,
  maskEin, publicRegistration, prefillFromTeam,
} from "../lambda_src/dashboard/registration.mjs";
import {
  RegistrationError, fileSecondaryProfile, submitProfile, fileA2PBrand, fileCampaign, attachNumber, purchaseNumber, fetchRemote,
} from "../lambda_src/dashboard/trusthub.mjs";
import { MOCK_BLOCKED_ROUTES, resolveView } from "../lambda_src/dashboard/mock_view.mjs";
import { isAuthorized } from "../lambda_src/authorizer/auth.mjs";

// A2P 10DLC business texting registration. Pure module + Twilio wrapper with a
// fake client. Negative cases first (coverage rule): missing values, bad
// formats, Twilio 4xx/5xx, duplicate submit, rejection → resubmit, no secret.

const GOOD = Object.freeze({
  business_name: "Shadow Creek Realty Group LLC", business_type: "llc", ein: "84-1234567",
  website_url: "https://shadowcreekrealty.com", license_number: "TREC 9001234",
  street: "1189 Shadow Creek Blvd", city: "Buda", state: "tx", postal_code: "78610",
  rep_first_name: "Karoly", rep_last_name: "Brown-Martinez", rep_email: "Karoly@ShadowCreekRealty.com", rep_phone: "(512) 555-0142",
  rep_title: "Broker / Owner", rep_job_position: "CEO",
  consent_attested: true, no_purchased_lists: true, terms_accepted: true, signature_name: "karoly  brown-martinez",
});
const TEAM = "TEAM-abc";
const SIG  = { name: "Karoly Brown-Martinez", ip: "203.0.113.9", userAgent: "UA" };

// ── validation ────────────────────────────────────────────────────────────────
test("full validation normalizes: state upper-cased, email lower-cased, phone E.164, EIN hyphenated", () => {
  const v = validateRegistrationForm({ ...GOOD });
  assert.equal(v.ok, true, v.error);
  assert.equal(v.fields.state, "TX");
  assert.equal(v.fields.rep_email, "karoly@shadowcreekrealty.com");
  assert.equal(v.fields.rep_phone, "+15125550142");
  assert.equal(v.fields.ein, "84-1234567");
  assert.equal(validateRegistrationForm({ ...GOOD, ein: "841234567" }).fields.ein, "84-1234567");
});
test("every required field missing is reported by name", () => {
  for (const f of ["business_name", "business_type", "website_url", "street", "city", "state", "postal_code", "rep_first_name", "rep_last_name", "rep_email", "rep_phone", "rep_title", "rep_job_position", "signature_name"]) {
    const v = validateRegistrationForm({ ...GOOD, [f]: "" });
    assert.equal(v.ok, false, f); assert.equal(v.field, f); assert.match(v.error, /required/);
  }
  const v = validateRegistrationForm({ ...GOOD, ein: "" });
  assert.equal(v.ok, false); assert.equal(v.field, "ein");
});
test("malformed values: EIN, URL, ZIP, state, phone, email, enums", () => {
  const bad = [["ein", "8-1234567"], ["ein", "84-12345678"], ["website_url", "shadowcreek.com"], ["website_url", "ftp://x.com"], ["postal_code", "7861"], ["postal_code", "78610-12"],
    ["state", "Texas"], ["state", "ZZ"], ["rep_phone", "555-0142"], ["rep_phone", "+44 20 7946 0958"], ["rep_email", "karoly@localhost"], ["business_type", "Limited Liability Corporation"], ["rep_job_position", "Broker"], ["business_name", "A"]];
  for (const [f, val] of bad) {
    const v = validateRegistrationForm({ ...GOOD, [f]: val });
    assert.equal(v.ok, false, `${f}=${val}`); assert.equal(v.field, f); assert.match(v.error, /invalid/);
  }
});
test("attestations must all be true booleans; a string 'true' is rejected", () => {
  for (const f of ["consent_attested", "no_purchased_lists", "terms_accepted"]) {
    assert.equal(validateRegistrationForm({ ...GOOD, [f]: false }).field, f);
    assert.equal(validateRegistrationForm({ ...GOOD, [f]: undefined }).field, f);
    const s = validateRegistrationForm({ ...GOOD, [f]: "true" }); assert.equal(s.ok, false); assert.match(s.error, /true or false/);
  }
});
test("signature must match the representative's name (case/space-insensitive)", () => {
  const v = validateRegistrationForm({ ...GOOD, signature_name: "K. Brown-Martinez" });
  assert.equal(v.ok, false); assert.equal(v.field, "signature_name");
});
test("sole proprietor is accepted as a draft but refused for automated submit", () => {
  const sp = { ...GOOD, business_type: "sole_proprietor", ein: "" };
  assert.equal(validateRegistrationForm(sp, { partial: true }).ok, true);
  const v = validateRegistrationForm(sp);
  assert.equal(v.ok, false); assert.equal(v.error, "sole_proprietor_not_automated"); assert.equal(v.field, "business_type");
});
test("partial (draft) validation: missing allowed, malformed present values still rejected", () => {
  assert.deepEqual(validateRegistrationForm({}, { partial: true }), { ok: true, fields: {} });
  const v = validateRegistrationForm({ ein: "nope" }, { partial: true });
  assert.equal(v.ok, false); assert.equal(v.field, "ein");
  assert.equal(validateRegistrationForm(null).ok, false);
  assert.equal(validateRegistrationForm([]).ok, false);
  assert.equal(validateRegistrationForm("x", { partial: true }).ok, false);
});
test("helpers: normalizeEin, toE164, maskEin", () => {
  assert.equal(normalizeEin("84-123456"), null);
  assert.equal(normalizeEin(" 84 1234567 "), "84-1234567");
  assert.equal(normalizeEin("841234567"), "84-1234567");
  assert.equal(toE164("5125550142"), "+15125550142");
  assert.equal(toE164(""), "");
  assert.equal(maskEin("84-1234567"), "••-•••4567");
  assert.equal(maskEin("garbage"), null);
});

// ── Twilio request bodies ─────────────────────────────────────────────────────
const F = validateRegistrationForm({ ...GOOD }).fields;
test("business end user attributes use Twilio's enum names", () => {
  const a = businessInfoAttributes(F);
  assert.equal(a.business_type, "Limited Liability Corporation");
  assert.equal(a.business_registration_identifier, "EIN");
  assert.equal(a.business_registration_number, "84-1234567");
  assert.equal(a.business_industry, "REAL_ESTATE");
  assert.equal(a.business_identity, "direct_customer");
  assert.equal(a.business_regions_of_operation, "USA_AND_CANADA");
  assert.equal(a.website_url, "https://shadowcreekrealty.com");
  for (const t of Object.values(BUSINESS_TYPES)) assert.ok(["Sole Proprietorship", "Partnership", "Limited Liability Corporation", "Co-operative", "Non-profit Corporation", "Corporation"].includes(t));
  assert.deepEqual([...JOB_POSITIONS], ["Director", "GM", "VP", "CEO", "CFO", "General Counsel", "Other"]);
});
test("representative attributes and address params", () => {
  assert.deepEqual(representativeAttributes(F), { first_name: "Karoly", last_name: "Brown-Martinez", email: "karoly@shadowcreekrealty.com", phone_number: "+15125550142", business_title: "Broker / Owner", job_position: "CEO" });
  assert.deepEqual(addressParams(F), { customerName: "Shadow Creek Realty Group LLC", street: "1189 Shadow Creek Blvd", city: "Buda", region: "TX", postalCode: "78610", isoCountry: "US", friendlyName: "Business address" });
  assert.equal(addressParams({ ...F, street2: "Suite 4" }).street, "1189 Shadow Creek Blvd, Suite 4");
  assert.equal(a2pCompanyType("llc"), "private");
  assert.equal(a2pCompanyType("non_profit"), "non-profit");
  assert.equal(a2pCompanyType("llc", "public"), "public");
});
test("campaign params stay inside Twilio's bounds and carry the brand", () => {
  const p = campaignParams({ fields: F, brandSid: "BN1", aiName: "Alex" });
  assert.equal(p.brandRegistrationSid, "BN1");
  assert.ok(p.description.length >= 40 && p.description.length <= 4096);
  assert.ok(p.messageFlow.length >= 40 && p.messageFlow.length <= 2048);
  assert.ok(p.messageSamples.length >= 2 && p.messageSamples.length <= 5);
  for (const s of p.messageSamples) assert.ok(s.length >= 20 && s.length <= 1024);
  assert.ok(p.optOutMessage.length >= 20 && p.optOutMessage.length <= 320);
  assert.ok(p.helpMessage.length >= 20 && p.helpMessage.length <= 320);
  assert.equal(p.usAppToPersonUsecase, "LOW_VOLUME");
  assert.equal(p.mock, undefined);
  assert.match(p.messageSamples[0], /Alex with Shadow Creek Realty Group LLC/);
  assert.equal(campaignParams({ fields: F, brandSid: "BN1", mock: true, usecase: "MIXED" }).mock, true);
  assert.throws(() => campaignParams({ fields: F }), /brandSid/);
  // a 300-char legal name blows the 320-char opt-out reply: refused before Twilio sees it
  assert.throws(() => campaignParams({ fields: { ...F, business_name: "X".repeat(300) }, brandSid: "BN1" }), /out of bounds/);
});
test("messaging service and number purchase params", () => {
  assert.deepEqual(messagingServiceParams({ teamId: TEAM, fields: F }), { friendlyName: "Shadow Creek Realty Group LLC TEAM-abc", useInboundWebhookOnNumber: true });
  assert.ok(messagingServiceParams({ teamId: TEAM, fields: { business_name: "Y".repeat(100) } }).friendlyName.length <= 64);
  assert.deepEqual(numberPurchaseParams("+15125550100", "https://api/sms"), { phoneNumber: "+15125550100", smsMethod: "POST", smsUrl: "https://api/sms" });
  assert.deepEqual(numberPurchaseParams("+15125550100", "https://api/sms", "https://api/voice"), { phoneNumber: "+15125550100", smsMethod: "POST", smsUrl: "https://api/sms", voiceMethod: "POST", voiceUrl: "https://api/voice" });
});
test("number search plan: rep area code → state → any; degrades with missing inputs", () => {
  assert.deepEqual(numberSearchPlan({ repPhone: "+15125550142", state: "TX" }), [
    { areaCode: 512, smsEnabled: true, limit: 1 }, { inRegion: "TX", smsEnabled: true, limit: 1 }, { smsEnabled: true, limit: 1 }]);
  assert.deepEqual(numberSearchPlan({ repPhone: "garbage", state: "Texas" }), [{ smsEnabled: true, limit: 1 }]);
  assert.deepEqual(numberSearchPlan(), [{ smsEnabled: true, limit: 1 }]);
});
test("policy SIDs: secret overrides > Twilio policy list by name > documented defaults", () => {
  const list = [{ sid: "RNsec", friendlyName: "Secondary Customer Profile of type Business" }, { sid: "RNa2p", friendlyName: "A2P Messaging: Local" }, { sid: "RNtf", friendlyName: "A2P Messaging: Toll-Free" }];
  assert.deepEqual(pickPolicySids(list), { secondary_profile: "RNsec", a2p_messaging: "RNa2p" });
  assert.deepEqual(pickPolicySids([], {}), DEFAULT_POLICY_SIDS);
  assert.deepEqual(pickPolicySids(null, { a2p_policy_sid: "RNx" }), { secondary_profile: DEFAULT_POLICY_SIDS.secondary_profile, a2p_messaging: "RNx" });
  assert.equal(pickPolicySids(list, { secondary_profile_policy_sid: "RNo" }).secondary_profile, "RNo");
});
test("secret contract: credentials + primary_profile_sid, REPLACE_ME counts as missing", () => {
  assert.deepEqual(missingSecretKeys({ accountSid: "AC", apiKeySid: "SK", apiKeySecret: "s", primary_profile_sid: "BU" }), []);
  assert.deepEqual(missingSecretKeys({ accountSid: "AC", apiKeySid: "SK", apiKeySecret: "s" }), ["primary_profile_sid"]);
  assert.deepEqual(missingSecretKeys({ accountSid: "REPLACE_ME", apiKeySid: "SK", apiKeySecret: "s", primary_profile_sid: "" }), ["accountSid", "primary_profile_sid"]);
  assert.equal(missingSecretKeys(null).length, 4);
});
test("Twilio error classification: 429/5xx/network transient, 4xx permanent; rejection reasons across shapes", () => {
  assert.equal(classifyTwilioError({ status: 429, message: "slow" }).transient, true);
  assert.equal(classifyTwilioError({ status: 503 }).transient, true);
  assert.equal(classifyTwilioError(new Error("ECONNRESET")).transient, true);
  const e = classifyTwilioError({ status: 400, code: 20001, message: "Missing required field" });
  assert.deepEqual(e, { transient: false, status: 400, code: 20001, message: "Missing required field" });
  assert.equal(rejectionReason([{ code: 1, message: "Name mismatch" }]), "Name mismatch");
  assert.equal(rejectionReason([{ description: "EIN not found" }]), "EIN not found");
  assert.equal(rejectionReason([{ failure_reason: "bad site" }]), "bad site");
  assert.equal(rejectionReason([]), "The registry did not accept the submission.");
  assert.equal(rejectionReason(null, "fb"), "fb");
});

// ── items + state machine ─────────────────────────────────────────────────────
test("draft item: keyed on the team partition, no pending GSI keys, merges fields over a previous draft", () => {
  const d1 = draftItem({ teamId: TEAM, fields: { business_name: "X" }, nowMs: 1000 });
  assert.equal(d1.PK, `TEAM#${TEAM}`); assert.equal(d1.SK, REGISTRATION_SK); assert.equal(d1.status, STATUS.DRAFT);
  assert.equal(d1.gsi1pk, undefined);
  const d2 = draftItem({ teamId: TEAM, fields: { city: "Buda" }, previous: d1, nowMs: 2000 });
  assert.deepEqual(d2.fields, { business_name: "X", city: "Buda" });
  assert.equal(d2.created_at, 1000); assert.equal(d2.updated_at, 2000);
  assert.throws(() => draftItem({ fields: {} }), /teamId/);
});
test("submitted item: in_review at stage profile, pending GSI keys, signature with ip/ua, Twilio ids carried", () => {
  const prev = { ...draftItem({ teamId: TEAM, fields: F, nowMs: 1 }), twilio: { customer_profile_sid: "BU1" } };
  const s = submittedItem({ teamId: TEAM, fields: F, previous: prev, nowMs: 5000, signature: SIG });
  assert.equal(s.status, STATUS.IN_REVIEW); assert.equal(s.stage, STAGE.PROFILE);
  assert.equal(s.gsi1pk, PENDING_GSI_PK); assert.equal(s.gsi1sk, TEAM);
  assert.deepEqual(s.signature, { name: SIG.name, at: 5000, ip: "203.0.113.9", user_agent: "UA" });
  assert.deepEqual(s.twilio, { customer_profile_sid: "BU1" });
  assert.equal(s.submit_count, 1); assert.equal(s.created_at, 1);
  assert.equal(s.history.at(-1).event, "submitted");
  assert.throws(() => submittedItem({ teamId: TEAM, fields: F, nowMs: 1 }), /signature/);
});
test("duplicate submit and editing a live registration are refused", () => {
  const live = { status: STATUS.LIVE }; const rev = { status: STATUS.IN_REVIEW };
  assert.throws(() => submittedItem({ teamId: TEAM, fields: F, previous: rev, signature: SIG }), /in_review/);
  assert.throws(() => submittedItem({ teamId: TEAM, fields: F, previous: live, signature: SIG }), /live/);
  assert.throws(() => draftItem({ teamId: TEAM, fields: {}, previous: rev }), /in_review/);
  assert.throws(() => draftItem({ teamId: TEAM, fields: {}, previous: live }), /live/);
});
test("state machine: profile stage", () => {
  const item = submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG });
  assert.deepEqual(nextStep({ item, remote: { profile: { status: "pending-review" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item, remote: { profile: { status: "in-review" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item, remote: { profile: { status: "draft" } } }), { action: "submit_profile" });
  assert.deepEqual(nextStep({ item, remote: { profile: { status: "twilio-approved" } } }), { action: "create_brand" });
  assert.deepEqual(nextStep({ item, remote: { profile: { status: "twilio-rejected", errors: [{ message: "Name mismatch" }] } } }), { action: "reject", source: "profile", reason: "Name mismatch" });
  assert.equal(nextStep({ item, remote: {} }).action, "wait");
  assert.equal(nextStep({ item, remote: { profile: { status: "weird" } } }).action, "wait");
  assert.deepEqual(nextStep({ item: { ...item, status: STATUS.DRAFT } }), { action: "none" });
  assert.deepEqual(nextStep({}), { action: "none" });
});
test("state machine: brand stage incl. EIN mismatch on an APPROVED brand", () => {
  const item = { ...submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG }), stage: STAGE.BRAND };
  assert.deepEqual(nextStep({ item, remote: {} }), { action: "create_brand" }); // trust product was pending last tick
  assert.deepEqual(nextStep({ item, remote: { brand: { status: "PENDING" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item, remote: { brand: { status: "IN_REVIEW" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item, remote: { brand: { status: "APPROVED", identityStatus: "VERIFIED" } } }), { action: "create_campaign" });
  assert.deepEqual(nextStep({ item, remote: { brand: { status: "APPROVED", identityStatus: "SELF_DECLARED" } } }), { action: "create_campaign" });
  const mm = nextStep({ item, remote: { brand: { status: "APPROVED", identityStatus: "UNVERIFIED" } } });
  assert.equal(mm.action, "reject"); assert.equal(mm.source, "brand"); assert.match(mm.reason, /IRS/);
  assert.deepEqual(nextStep({ item, remote: { brand: { status: "FAILED", failureReason: "Tax ID mismatch" } } }), { action: "reject", source: "brand", reason: "Tax ID mismatch" });
  assert.equal(nextStep({ item, remote: { brand: { status: "SUSPENDED", errors: [{ description: "suspended" }] } } }).reason, "suspended");
});
test("state machine: campaign, number and done stages", () => {
  const base = submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG });
  const c = { ...base, stage: STAGE.CAMPAIGN };
  assert.deepEqual(nextStep({ item: c, remote: {} }), { action: "create_campaign" });
  assert.deepEqual(nextStep({ item: c, remote: { campaign: { campaignStatus: "PENDING" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item: c, remote: { campaign: { campaignStatus: "IN_PROGRESS" } } }), { action: "wait" });
  assert.deepEqual(nextStep({ item: c, remote: { campaign: { campaignStatus: "VERIFIED" } } }), { action: "attach_number" });
  assert.deepEqual(nextStep({ item: c, remote: { campaign: { campaignStatus: "FAILED", errors: [{ error_code: 1, description: "Opt-in unclear" }] } } }), { action: "reject", source: "campaign", reason: "Opt-in unclear" });
  assert.deepEqual(nextStep({ item: { ...base, stage: STAGE.NUMBER } }), { action: "attach_number" });
  assert.deepEqual(nextStep({ item: { ...base, stage: STAGE.DONE } }), { action: "none" });
  assert.equal(nextStep({ item: { ...base, stage: "bogus" } }).action, "wait");
});
test("transitions: stage → live clears rejection and GSI keys; reject/error leave review; transient keeps review", () => {
  const s = submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG });
  const b = applyTransition(s, { type: "stage", stage: STAGE.BRAND, twilio: { brand_sid: "BN1" }, detail: "filed" }, 10);
  assert.equal(b.stage, STAGE.BRAND); assert.equal(b.twilio.brand_sid, "BN1"); assert.equal(b.gsi1pk, PENDING_GSI_PK);
  const t = applyTransition(b, { type: "transient", message: "503" }, 11);
  assert.equal(t.status, STATUS.IN_REVIEW); assert.equal(t.last_error.transient, true); assert.equal(t.gsi1pk, PENDING_GSI_PK);
  const w = applyTransition(t, { type: "wait" }, 12);
  assert.equal(w.last_error, undefined); assert.equal(w.last_checked_at, 12);
  const l = applyTransition({ ...w, rejection: { source: "brand" } }, { type: "live" }, 13);
  assert.equal(l.status, STATUS.LIVE); assert.equal(l.stage, STAGE.DONE); assert.equal(l.live_at, 13);
  assert.equal(l.gsi1pk, undefined); assert.equal(l.rejection, undefined);
  const r = applyTransition(b, { type: "reject", source: "brand", reason: "Tax ID mismatch" }, 14);
  assert.equal(r.status, STATUS.REJECTED); assert.deepEqual(r.rejection, { source: "brand", reason: "Tax ID mismatch", at: 14 }); assert.equal(r.gsi1pk, undefined);
  const e = applyTransition(b, { type: "error", message: "boom", status: 400, code: 1, twilio: { trust_product_sid: "BU9" } }, 15);
  assert.equal(e.status, STATUS.ERROR); assert.equal(e.error.status, 400); assert.equal(e.twilio.trust_product_sid, "BU9"); assert.equal(e.gsi1pk, undefined);
  assert.throws(() => applyTransition(b, { type: "nope" }), /unknown transition/);
});
test("rejection → resubmit keeps Twilio ids, records resubmit_of, counts submits", () => {
  const s = submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG });
  const filed = applyTransition(s, { type: "stage", stage: STAGE.BRAND, twilio: { customer_profile_sid: "BU1", brand_sid: "BN1" } }, 2);
  const rej = applyTransition(filed, { type: "reject", source: "brand", reason: "Tax ID mismatch" }, 3);
  const fixed = draftItem({ teamId: TEAM, fields: { business_name: "Shadow Creek Realty Group, LLC" }, previous: rej, nowMs: 4 });
  assert.equal(fixed.status, STATUS.REJECTED); // still shows the banner until resubmitted
  const re = submittedItem({ teamId: TEAM, fields: { ...F, business_name: fixed.fields.business_name }, previous: fixed, nowMs: 5, signature: SIG });
  assert.equal(re.status, STATUS.IN_REVIEW); assert.equal(re.stage, STAGE.PROFILE);
  assert.deepEqual(re.twilio, { customer_profile_sid: "BU1", brand_sid: "BN1" });
  assert.deepEqual(re.resubmit_of, { source: "brand", at: 3 });
  assert.equal(re.submit_count, 2); assert.equal(re.history.at(-1).event, "resubmitted");
  assert.equal(re.rejection, undefined);
});
test("history is capped at 25 entries", () => {
  let item = submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG });
  for (let i = 0; i < 40; i++) item = applyTransition(item, { type: "stage", stage: STAGE.BRAND }, i);
  assert.equal(item.history.length, 25);
});

// ── public views ──────────────────────────────────────────────────────────────
test("public view masks the EIN once filed, drops Twilio ids and raw errors", () => {
  const s = applyTransition(submittedItem({ teamId: TEAM, fields: F, nowMs: 1, signature: SIG }), { type: "stage", stage: STAGE.BRAND, twilio: { brand_sid: "BN1" } }, 2);
  const p = publicRegistration(s, { team: { twilio_number: "+15125550100" } });
  assert.equal(p.fields.ein, "••-•••4567");
  assert.equal(p.twilio, undefined); assert.equal(p.gsi1pk, undefined); assert.equal(p.PK, undefined);
  assert.equal(p.signature.name, SIG.name); assert.equal(p.signature.ip, undefined);
  assert.equal(p.twilio_number, "+15125550100");
  assert.deepEqual(p.history.map((h) => h.event), ["submitted", "stage_brand"]);
  // drafts and rejected registrations return the full EIN so the broker can edit it
  const d = publicRegistration(draftItem({ teamId: TEAM, fields: F, nowMs: 1 }));
  assert.equal(d.fields.ein, "84-1234567"); assert.equal(d.twilio_number, null);
  const r = publicRegistration(applyTransition(s, { type: "reject", source: "brand", reason: "x" }, 3));
  assert.equal(r.fields.ein, "84-1234567"); assert.equal(r.rejection.reason, "x");
  assert.equal(publicRegistration(null), null);
});
test("prefill from team metadata and the caller's email", () => {
  assert.deepEqual(prefillFromTeam({ brokerage_name: "Shadow Creek", broker_name: "Karoly Brown Martinez" }, { email: "k@x.com" }),
    { business_name: "Shadow Creek", rep_first_name: "Karoly", rep_last_name: "Brown Martinez", rep_email: "k@x.com", rep_title: "Broker / Owner" });
  assert.deepEqual(prefillFromTeam(null), { business_name: "", rep_first_name: "", rep_last_name: "", rep_email: "", rep_title: "Broker / Owner" });
});

// ── Twilio wrapper with a fake client ────────────────────────────────────────
function fakeClient({ fail = {}, profileStatus = "twilio-approved", trustStatus = "twilio-approved", evaluation = "compliant", available = [{ phoneNumber: "+15125550199" }] } = {}) {
  const calls = [];
  let n = 0;
  // Twilio SDK shape: `resource(sid)` is a SYNCHRONOUS accessor returning a context; create/fetch/update/remove are async.
  const acc = (name, fn) => Object.assign((...args) => { calls.push([name, ...args]); return fn(...args); }, {});
  const rec = (name, fn) => async (...args) => {
    calls.push([name, ...args]);
    if (fail[name]) throw Object.assign(new Error(fail[name].message ?? `${name} failed`), fail[name]);
    return fn ? fn(...args) : { sid: `${name.replace(/\W/g, "_")}_${++n}` };
  };
  const th = {
    customerProfiles: Object.assign(acc("customerProfiles", (sid) => ({
      customerProfilesEntityAssignments: { create: rec("profile.assign") },
      customerProfilesEvaluations:       { create: rec("profile.evaluate", () => ({ status: evaluation, results: [{ friendly_name: "Business info", passed: false, fields: [{ friendly_name: "website_url", passed: false }] }] })) },
      update: rec("profile.update", (p) => ({ sid, ...p })),
      fetch:  rec("profile.fetch", () => ({ sid, status: profileStatus, errors: [{ message: "Name mismatch" }] })),
    })), { create: rec("customerProfiles.create") }),
    endUsers: Object.assign(acc("endUsers", () => ({ update: rec("endUsers.update") })), { create: rec("endUsers.create") }),
    supportingDocuments: { create: rec("supportingDocuments.create") },
    trustProducts: Object.assign(acc("trustProducts", (sid) => ({
      trustProductsEntityAssignments: { create: rec("trust.assign") },
      trustProductsEvaluations:       { create: rec("trust.evaluate", () => ({ status: evaluation, results: [] })) },
      update: rec("trust.update"),
      fetch:  rec("trust.fetch", () => ({ sid, status: trustStatus, errors: [] })),
    })), { create: rec("trustProducts.create") }),
    policies: { list: rec("policies.list", () => []) },
  };
  const msg = {
    brandRegistrations: Object.assign(acc("brandRegistrations", (sid) => ({
      fetch:  rec("brand.fetch", () => ({ sid, status: "APPROVED", identityStatus: "VERIFIED" })),
      update: rec("brand.update", () => ({ sid, status: "PENDING" })),
    })), { create: rec("brandRegistrations.create", () => ({ sid: "BN1", status: "PENDING" })) }),
    services: Object.assign(acc("services", () => ({
      usAppToPerson: Object.assign(acc("usAppToPerson", (cid) => ({ fetch: rec("campaign.fetch", () => ({ sid: cid, campaignStatus: "VERIFIED" })), remove: rec("campaign.remove") })), { create: rec("usAppToPerson.create", () => ({ sid: "QE1", campaignStatus: "PENDING" })) }),
      phoneNumbers:  Object.assign(acc("servicePhoneNumbers", () => ({ remove: rec("service.number.remove") })), { create: rec("service.number.create") }),
    })), { create: rec("services.create", () => ({ sid: "MG1" })) }),
  };
  const client = {
    trusthub: { v1: th }, messaging: { v1: msg },
    addresses: { create: rec("addresses.create", () => ({ sid: "AD1" })) },
    availablePhoneNumbers: acc("availablePhoneNumbers", () => ({ local: { list: rec("available.list", (opts) => (opts.areaCode ? [] : available)) } })),
    incomingPhoneNumbers: { create: rec("incomingPhoneNumbers.create", (p) => ({ sid: "PN1", phoneNumber: p.phoneNumber })) },
  };
  return { client, calls, names: () => calls.map((c) => c[0]) };
}
const SECRET = { accountSid: "AC", apiKeySid: "SK", apiKeySecret: "s", primary_profile_sid: "BUprimary", messaging_service_sid: "MGshared" };

test("fileSecondaryProfile: full chain in order, primary profile assigned, submitted for review", async () => {
  const { client, calls, names } = fakeClient();
  const ids = await fileSecondaryProfile({ client, secret: SECRET, policySid: "RNsec", teamId: TEAM, fields: F, notifyEmail: "ops@appointmentturn.com" });
  assert.deepEqual(names().filter((n) => !["customerProfiles", "endUsers", "trustProducts"].includes(n)), [
    "customerProfiles.create", "endUsers.create", "endUsers.create", "addresses.create", "supportingDocuments.create",
    "profile.assign", "profile.assign", "profile.assign", "profile.assign", "profile.evaluate", "profile.update"]);
  const create = calls.find((c) => c[0] === "customerProfiles.create")[1];
  assert.equal(create.email, "ops@appointmentturn.com"); assert.equal(create.policySid, "RNsec");
  const assigned = calls.filter((c) => c[0] === "profile.assign").map((c) => c[1].objectSid);
  assert.ok(assigned.includes("BUprimary"), "primary ISV profile must be assigned");
  assert.ok(assigned.includes(ids.business_end_user_sid) && assigned.includes(ids.rep_end_user_sid) && assigned.includes(ids.document_sid));
  assert.deepEqual(calls.find((c) => c[0] === "profile.update")[1], { status: "pending-review" });
  assert.equal(ids.profile_assigned, true); assert.equal(ids.address_sid, "AD1");
  const eu = calls.filter((c) => c[0] === "endUsers.create").map((c) => c[1].type);
  assert.deepEqual(eu, ["customer_profile_business_information", "authorized_representative_1"]);
});
test("fileSecondaryProfile resumes from stored ids: nothing recreated, end users updated, profile re-submitted", async () => {
  const { client, names, calls } = fakeClient();
  const ids = { customer_profile_sid: "BU1", business_end_user_sid: "IT1", rep_end_user_sid: "IT2", address_sid: "AD1", document_sid: "RD1", profile_assigned: true };
  const out = await fileSecondaryProfile({ client, secret: SECRET, policySid: "RNsec", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids });
  assert.deepEqual(out, ids);
  assert.equal(names().filter((n) => n.endsWith(".create")).length, 0, "nothing recreated");
  assert.equal(calls.filter((c) => c[0] === "endUsers.update").length, 2);
  assert.ok(names().includes("profile.update"));
});
test("fileSecondaryProfile: a non-compliant evaluation is a permanent RegistrationError naming the field; partial ids ride on the error", async () => {
  const { client } = fakeClient({ evaluation: "noncompliant" });
  await assert.rejects(fileSecondaryProfile({ client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z" }),
    (e) => e instanceof RegistrationError && e.code === "profile_noncompliant" && /website_url/.test(e.message) && e.status === 400 && Boolean(e.ids.customer_profile_sid));
  const { client: c2 } = fakeClient({ fail: { "addresses.create": { status: 503, message: "upstream" } } });
  await assert.rejects(fileSecondaryProfile({ client: c2, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z" }),
    (e) => e.status === 503 && Boolean(e.ids.business_end_user_sid && e.ids.rep_end_user_sid) && !e.ids.address_sid);
});
test("fileSecondaryProfile: a duplicate entity assignment (409) is tolerated, other 4xx are not", async () => {
  const ok = fakeClient({ fail: { "profile.assign": { status: 409, message: "already assigned" } } });
  const ids = await fileSecondaryProfile({ client: ok.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z" });
  assert.equal(ids.profile_assigned, true);
  const bad = fakeClient({ fail: { "profile.assign": { status: 400, message: "invalid object" } } });
  await assert.rejects(fileSecondaryProfile({ client: bad.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z" }), /invalid object/);
});
test("submitProfile re-evaluates and re-submits an existing profile", async () => {
  const { client, names } = fakeClient();
  await submitProfile({ client, policySid: "RN", ids: { customer_profile_sid: "BU1" } });
  assert.deepEqual(names().filter((n) => n !== "customerProfiles"), ["profile.evaluate", "profile.update"]);
});
test("fileA2PBrand: trust product chain, then STANDARD brand under both bundles; mock flag passes through", async () => {
  const { client, calls, names } = fakeClient();
  const r = await fileA2PBrand({ client, secret: SECRET, policySid: "RNa2p", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: { customer_profile_sid: "BU1" } });
  assert.equal(r.waiting, null); assert.equal(r.ids.brand_sid, "BN1"); assert.equal(r.ids.trust_submitted, true);
  const eu = calls.find((c) => c[0] === "endUsers.create")[1];
  assert.equal(eu.type, "us_a2p_messaging_profile_information"); assert.deepEqual(eu.attributes, { company_type: "private" });
  const assigned = calls.filter((c) => c[0] === "trust.assign").map((c) => c[1].objectSid);
  assert.ok(assigned.includes("BU1") && assigned.includes(r.ids.a2p_end_user_sid));
  assert.deepEqual(calls.find((c) => c[0] === "brandRegistrations.create")[1], { customerProfileBundleSid: "BU1", a2PProfileBundleSid: r.ids.trust_product_sid, brandType: "STANDARD" });
  assert.ok(names().indexOf("trust.fetch") < names().indexOf("brandRegistrations.create"));
  const m = fakeClient();
  const r2 = await fileA2PBrand({ client: m.client, secret: { ...SECRET, a2p_company_type: "public" }, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: { customer_profile_sid: "BU1" }, mock: true });
  assert.equal(m.calls.find((c) => c[0] === "brandRegistrations.create")[1].mock, true);
  assert.deepEqual(m.calls.find((c) => c[0] === "endUsers.create")[1].attributes, { company_type: "public" });
  assert.equal(r2.ids.brand_sid, "BN1");
});
test("fileA2PBrand waits while the trust product is pending and refuses a rejected one; re-registers an existing brand on resubmit", async () => {
  const pend = fakeClient({ trustStatus: "pending-review" });
  const r = await fileA2PBrand({ client: pend.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: { customer_profile_sid: "BU1" } });
  assert.equal(r.waiting, "trust_product"); assert.equal(r.ids.brand_sid, undefined); assert.equal(r.ids.trust_submitted, true);
  assert.ok(!pend.names().includes("brandRegistrations.create"));
  // next tick: resumes with stored ids, nothing recreated
  const again = fakeClient();
  const r2 = await fileA2PBrand({ client: again.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: r.ids });
  assert.deepEqual(again.names().filter((n) => n !== "trustProducts"), ["trust.fetch", "brandRegistrations.create"]);
  assert.equal(r2.ids.brand_sid, "BN1");
  const rej = fakeClient({ trustStatus: "twilio-rejected" });
  await assert.rejects(fileA2PBrand({ client: rej.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: { customer_profile_sid: "BU1" } }), (e) => e.code === "trust_product_rejected");
  const re = fakeClient();
  await fileA2PBrand({ client: re.client, secret: SECRET, policySid: "RN", teamId: TEAM, fields: F, notifyEmail: "x@y.z", ids: { ...r.ids, brand_sid: "BN1" }, reregister: true });
  assert.ok(re.names().includes("brand.update") && !re.names().includes("brandRegistrations.create"));
});
test("fileCampaign: per-tenant service with inbound on the number, campaign under the brand; FAILED campaign recreated", async () => {
  const { client, calls } = fakeClient();
  const ids = await fileCampaign({ client, secret: { ...SECRET, ai_display_name: "Alex", campaign_usecase: "MIXED" }, teamId: TEAM, fields: F, ids: { brand_sid: "BN1" } });
  assert.equal(ids.messaging_service_sid, "MG1"); assert.equal(ids.campaign_sid, "QE1");
  assert.deepEqual(calls.find((c) => c[0] === "services.create")[1], { friendlyName: "Shadow Creek Realty Group LLC TEAM-abc", useInboundWebhookOnNumber: true });
  const camp = calls.find((c) => c[0] === "usAppToPerson.create")[1];
  assert.equal(camp.brandRegistrationSid, "BN1"); assert.equal(camp.usAppToPersonUsecase, "MIXED"); assert.match(camp.messageSamples[0], /Alex/);
  const rc = fakeClient();
  const ids2 = await fileCampaign({ client: rc.client, secret: SECRET, teamId: TEAM, fields: F, ids: { brand_sid: "BN1", messaging_service_sid: "MG1", campaign_sid: "QEold" }, recreate: true });
  assert.deepEqual(rc.names().filter((n) => !["services", "usAppToPerson"].includes(n)), ["campaign.remove", "usAppToPerson.create"]);
  assert.equal(ids2.campaign_sid, "QE1");
  const noop = fakeClient();
  await fileCampaign({ client: noop.client, secret: SECRET, teamId: TEAM, fields: F, ids: { brand_sid: "BN1", messaging_service_sid: "MG1", campaign_sid: "QE1" } });
  assert.deepEqual(noop.calls, []);
  await assert.rejects(fileCampaign({ client: fakeClient().client, secret: SECRET, teamId: TEAM, fields: F, ids: {} }), /brandSid/);
});
test("attachNumber moves the number off the shared service onto the tenant's; tolerates 404/409; refuses a team without a number", async () => {
  const { client, calls } = fakeClient();
  await attachNumber({ client, secret: SECRET, team: { team_id: TEAM, twilio_number_sid: "PN1" }, messagingServiceSid: "MG1" });
  assert.deepEqual(calls.filter((c) => c[0] === "services").map((c) => c[1]), ["MGshared", "MG1"]);
  assert.deepEqual(calls.find((c) => c[0] === "service.number.create")[1], { phoneNumberSid: "PN1" });
  const tol = fakeClient({ fail: { "service.number.remove": { status: 404 }, "service.number.create": { status: 409, message: "already" } } });
  await attachNumber({ client: tol.client, secret: SECRET, team: { twilio_number_sid: "PN1" }, messagingServiceSid: "MG1" });
  const hard = fakeClient({ fail: { "service.number.create": { status: 400, message: "bad" } } });
  await assert.rejects(attachNumber({ client: hard.client, secret: SECRET, team: { twilio_number_sid: "PN1" }, messagingServiceSid: "MG1" }), /bad/);
  await assert.rejects(attachNumber({ client, secret: SECRET, team: {}, messagingServiceSid: "MG1" }), (e) => e.code === "no_number" && e.status === 409);
  const noShared = fakeClient();
  await attachNumber({ client: noShared.client, secret: { ...SECRET, messaging_service_sid: undefined }, team: { twilio_number_sid: "PN1" }, messagingServiceSid: "MG1" });
  assert.ok(!noShared.names().includes("service.number.remove"));
});
test("purchaseNumber walks the search plan, sets both webhooks, parks the number on the shared service; null when nothing is available", async () => {
  const { client, calls } = fakeClient(); // area-code search returns [], state search hits
  const r = await purchaseNumber({ client, secret: SECRET, fields: F, smsUrl: "https://api/sms", voiceUrl: "https://api/voice" });
  assert.deepEqual(r, { phoneNumber: "+15125550199", sid: "PN1" });
  assert.deepEqual(calls.filter((c) => c[0] === "available.list").map((c) => c[1]), [{ areaCode: 512, smsEnabled: true, limit: 1 }, { inRegion: "TX", smsEnabled: true, limit: 1 }]);
  assert.deepEqual(calls.find((c) => c[0] === "incomingPhoneNumbers.create")[1], { phoneNumber: "+15125550199", smsMethod: "POST", smsUrl: "https://api/sms", voiceMethod: "POST", voiceUrl: "https://api/voice" });
  assert.deepEqual(calls.find((c) => c[0] === "service.number.create")[1], { phoneNumberSid: "PN1" });
  const none = fakeClient({ available: [] });
  assert.equal(await purchaseNumber({ client: none.client, secret: SECRET, fields: F, smsUrl: "u" }), null);
  assert.ok(!none.names().includes("incomingPhoneNumbers.create"));
  // shared-service attach failure is logged, not fatal (the number is still ours)
  const park = fakeClient({ fail: { "service.number.create": { status: 400, message: "no" } } });
  const logs = [];
  assert.equal((await purchaseNumber({ client: park.client, secret: SECRET, fields: F, smsUrl: "u", log: (o) => logs.push(o) })).sid, "PN1");
  assert.ok(logs.some((l) => l.event === "A2P_PARK_ON_SHARED_FAILED"));
});
test("fetchRemote reads only the current stage's object and returns {} when its id is missing", async () => {
  const { client } = fakeClient({ profileStatus: "in-review" });
  assert.deepEqual(await fetchRemote({ client, item: { stage: "profile", twilio: { customer_profile_sid: "BU1" } } }), { profile: { status: "in-review", errors: [{ message: "Name mismatch" }] } });
  assert.deepEqual(await fetchRemote({ client, item: { stage: "profile", twilio: {} } }), {});
  assert.deepEqual(await fetchRemote({ client, item: { stage: "brand", twilio: { brand_sid: "BN1" } } }), { brand: { status: "APPROVED", identityStatus: "VERIFIED", failureReason: null, errors: [] } });
  assert.deepEqual(await fetchRemote({ client, item: { stage: "brand", twilio: {} } }), {});
  assert.deepEqual(await fetchRemote({ client, item: { stage: "campaign", twilio: { messaging_service_sid: "MG1", campaign_sid: "QE1" } } }), { campaign: { campaignStatus: "VERIFIED", errors: [] } });
  assert.deepEqual(await fetchRemote({ client, item: { stage: "campaign", twilio: { campaign_sid: "QE1" } } }), {});
  assert.deepEqual(await fetchRemote({ client, item: { stage: "done", twilio: {} } }), {});
  const down = fakeClient({ fail: { "profile.fetch": { status: 500, message: "down" } } });
  await assert.rejects(fetchRemote({ client: down.client, item: { stage: "profile", twilio: { customer_profile_sid: "BU1" } } }), /down/);
});

// ── wiring contracts ──────────────────────────────────────────────────────────
test("registration routes are broker-only and never run against the mock tenant", () => {
  assert.equal(isAuthorized("agent", "GET /v1/team/registration"), false);
  assert.equal(isAuthorized("agent", "POST /v1/team/registration"), false);
  assert.equal(isAuthorized("broker", "POST /v1/team/registration"), true);
  assert.ok(MOCK_BLOCKED_ROUTES.has("GET /v1/team/registration") && MOCK_BLOCKED_ROUTES.has("POST /v1/team/registration"));
  assert.equal(resolveView({ query: { view: "mock" }, environment: "dev", route: "POST /v1/team/registration", teamId: "T" }).blocked, true);
});
test("handler, Terraform and page agree on the routes, the poller action and the pending index", () => {
  const idx  = readFileSync(new URL("../lambda_src/dashboard/index.mjs", import.meta.url), "utf8");
  const api  = readFileSync(new URL("../apigateway.tf", import.meta.url), "utf8");
  const iam  = readFileSync(new URL("../iam.tf", import.meta.url), "utf8");
  const eb   = readFileSync(new URL("../eventbridge.tf", import.meta.url), "utf8");
  const html = readFileSync(new URL("../../code/dashboard/index.html", import.meta.url), "utf8");
  for (const r of ['"GET /v1/team/registration"', '"POST /v1/team/registration"']) { assert.ok(idx.includes(r), `handler ${r}`); assert.ok(api.includes(r), `apigateway ${r}`); }
  assert.ok(idx.includes('event?.action === "registration_poll"'));
  assert.ok(eb.includes('jsonencode({ action = "registration_poll" })') && eb.includes('aws_lambda_function.fn["dashboard"]'));
  assert.ok(iam.includes('"REGISTRATION#PENDING"') && iam.includes("index/lead-status-index"), "poller index grant");
  assert.ok(iam.includes("aws_secretsmanager_secret.twilio.arn,      # A2P 10DLC"), "dashboard role must read the Twilio secret");
  assert.equal(PENDING_GSI_PK, "REGISTRATION#PENDING");
  assert.ok(html.includes('id="reg"') && html.includes("/v1/team/registration") && !html.includes("Contact setup"), "page card");
  // Compact card in the grid (like FUB) + the flow in a modal; the card never renders the form inline.
  assert.ok(html.includes('id="reg-card"') && html.includes('id="reg-open"') && html.includes('id="reg-chip"'), "compact card");
  assert.ok(html.includes('id="reg-overlay"') && html.includes('id="reg-close"') && html.includes('role="dialog"'), "modal");
  const gridStart = html.indexOf('<div class="grid">'), cardAt = html.indexOf('id="reg-card"'), fubAt = html.indexOf("Follow Up Boss\n");
  assert.ok(gridStart < cardAt && cardAt < fubAt, "registration card sits first in the grid");
  assert.ok(html.indexOf('id="reg-overlay"') > html.indexOf("</main>"), "modal lives outside the grid");
  for (const fn of ["function renderRegCard", "function openRegModal", "function closeRegModal"]) assert.ok(html.includes(fn), fn);
  assert.match(html, /e\.key === 'Escape'/, "Escape closes the modal");
  assert.match(html.slice(html.indexOf("async function postRegistration")), /credentials:\s*'include'/);
  const deps = JSON.parse(readFileSync(new URL("../lambda_src/dashboard/package.json", import.meta.url), "utf8")).dependencies;
  assert.ok(deps.twilio, "dashboard zip must bundle twilio");
});
