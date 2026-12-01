import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONSENT_SOURCE_POLICIES, PROOF_REQUIRED, DOCUMENTED_BASIS,
  normalizeSource, getConsentPolicy, evaluateSourceConsent,
} from "../lambda_src/ingest/consent_policy.mjs";
import { buildConsentRecord } from "../lambda_src/ingest/consent.mjs";

// KAN-62: per-source consent verification at ingest — the caller's opted_in
// boolean is no longer sufficient. Full accept/reject matrix per source type:
// proof-required (form_capture + provider_event), documented-basis, disabled,
// and unregistered (default-deny).

// ── Registry invariants (AC: each enabled source has a registered policy) ────
test("registry: every entry has a valid mode, a non-empty basis, and an explicit enabled flag", () => {
  const entries = Object.entries(CONSENT_SOURCE_POLICIES);
  assert.ok(entries.length > 0);
  for (const [source, p] of entries) {
    assert.ok([PROOF_REQUIRED, DOCUMENTED_BASIS].includes(p.mode), `${source}: mode`);
    assert.ok(typeof p.basis === "string" && p.basis.length > 0, `${source}: basis`);
    assert.equal(typeof p.enabled, "boolean", `${source}: enabled`);
    if (p.mode === PROOF_REQUIRED) {
      assert.ok(["form_capture", "provider_event"].includes(p.proofKind), `${source}: proofKind`);
    }
    assert.equal(source, normalizeSource(source), `${source}: registry key must be normalized`);
  }
});

test("registry: currently enabled sources are exactly the proof-capable ones (demo, website, fub)", () => {
  const enabled = Object.entries(CONSENT_SOURCE_POLICIES)
    .filter(([, p]) => p.enabled).map(([s]) => s).sort();
  assert.deepEqual(enabled, ["demo", "fub", "website"]);
});

test("registry: portal sources are registered documented-basis but disabled pending terms review", () => {
  for (const source of ["zillow", "facebook"]) {
    const p = CONSENT_SOURCE_POLICIES[source];
    assert.equal(p.mode, DOCUMENTED_BASIS, source);
    assert.equal(p.enabled, false, source);
  }
});

// ── Source normalization / lookup ────────────────────────────────────────────
test("lookup is case/whitespace-insensitive and matches the source_key normalization", () => {
  assert.equal(getConsentPolicy("Website"), CONSENT_SOURCE_POLICIES.website);
  assert.equal(getConsentPolicy("  ZILLOW  "), CONSENT_SOURCE_POLICIES.zillow);
  assert.equal(getConsentPolicy("gmail-import"), null);
  assert.equal(getConsentPolicy(undefined), null);
});

// ── Unregistered source → reject (AC: logged, alertable event; default-deny) ─
test("unregistered source is rejected", () => {
  for (const source of ["craigslist", "unknown", "", "   ", null, undefined]) {
    const v = evaluateSourceConsent(source, { verbatim: "I agree", url: "https://x/y" });
    assert.deepEqual(v, { allow: false, reason: "unregistered_source" }, String(source));
  }
});

// ── Proof-required / form_capture (website) ──────────────────────────────────
const PROOF = { verbatim: "I agree to receive automated texts", url: "https://site.com/contact", ip: "203.0.113.7" };

test("website: missing verbatim AND url → rejected, both fields named", () => {
  const v = evaluateSourceConsent("website", {});
  assert.equal(v.allow, false);
  assert.equal(v.reason, "missing_proof");
  assert.deepEqual(v.missing, ["consent_text", "consent_url"]);
});
test("website: verbatim without url → rejected", () => {
  const v = evaluateSourceConsent("website", { verbatim: PROOF.verbatim });
  assert.deepEqual(v.missing, ["consent_url"]);
});
test("website: url without verbatim → rejected", () => {
  const v = evaluateSourceConsent("website", { url: PROOF.url });
  assert.deepEqual(v.missing, ["consent_text"]);
});
test("website: blank / non-string proof fields do not count", () => {
  assert.equal(evaluateSourceConsent("website", { verbatim: "   ", url: PROOF.url }).allow, false);
  assert.equal(evaluateSourceConsent("website", { verbatim: 12345, url: PROOF.url }).allow, false);
});
test("website: full proof → accepted with the policy basis and proof passthrough", () => {
  const v = evaluateSourceConsent("Website", PROOF);
  assert.deepEqual(v, {
    allow: true,
    basis: "website_form_opt_in",
    proof: { verbatim: PROOF.verbatim, url: PROOF.url, ip: PROOF.ip },
  });
});
test("website: ip is optional — accepted without it, proof.ip is null", () => {
  const v = evaluateSourceConsent("website", { verbatim: PROOF.verbatim, url: PROOF.url });
  assert.equal(v.allow, true);
  assert.equal(v.proof.ip, null);
});

// ── Proof-required / provider_event (fub) ────────────────────────────────────
test("fub: missing event reference → rejected", () => {
  for (const eventRef of [undefined, null, "", "   "]) {
    const v = evaluateSourceConsent("fub", { eventRef });
    assert.equal(v.allow, false, String(eventRef));
    assert.equal(v.reason, "missing_proof");
    assert.deepEqual(v.missing, ["event_ref"]);
  }
});
test("fub: provider event id → accepted with the FUB basis; numeric ids coerce to string", () => {
  assert.deepEqual(evaluateSourceConsent("fub", { eventRef: 555 }), {
    allow: true, basis: "fub_inbound_inquiry", proof: { eventRef: "555" },
  });
});
test("fub: form-capture fields are NOT accepted in place of the event reference", () => {
  assert.equal(evaluateSourceConsent("fub", PROOF).allow, false);
});

// ── Documented-basis sources ─────────────────────────────────────────────────
test("zillow/facebook: rejected while disabled — even with proof attached", () => {
  for (const source of ["zillow", "Facebook"]) {
    assert.deepEqual(evaluateSourceConsent(source, PROOF),
      { allow: false, reason: "source_disabled" }, source);
  }
});

const REVIEWED = Object.freeze({
  zillow: { mode: DOCUMENTED_BASIS, basis: "portal_inquiry_zillow", enabled: true },
});
test("documented-basis: once enabled (terms reviewed) → accepted with the documented basis, no proof", () => {
  const v = evaluateSourceConsent("zillow", {}, REVIEWED);
  assert.deepEqual(v, { allow: true, basis: "portal_inquiry_zillow", proof: null });
});

// ── Verdict → consent record (AC: proof stored; correct consent_basis) ───────
test("proof-required verdict flows into a consent record carrying the proof", () => {
  const v = evaluateSourceConsent("website", PROOF);
  const r = buildConsentRecord({
    teamId: "t1", leadId: "LEAD#+1555", phone: "+1555", source: "website",
    basis: v.basis, verbatim: v.proof.verbatim, ip: v.proof.ip, url: v.proof.url, nowMs: 1_000,
  });
  assert.equal(r.consent_basis, "website_form_opt_in");
  assert.equal(r.verbatim_consent, PROOF.verbatim);
  assert.equal(r.consent_url, PROOF.url);
  assert.equal(r.consent_ip, PROOF.ip);
});
test("fub verdict flows into a consent record carrying the event reference", () => {
  const v = evaluateSourceConsent("fub", { eventRef: 999 });
  const r = buildConsentRecord({
    teamId: "t1", leadId: "LEAD#+1555", phone: "+1555", source: "Zillow",
    basis: v.basis, eventRef: v.proof.eventRef, nowMs: 1_000,
  });
  assert.equal(r.consent_basis, "fub_inbound_inquiry");
  assert.equal(r.inbound_event_ref, "999");
  assert.equal("verbatim_consent" in r, false);
});
test("documented-basis verdict produces a record with the documented consent_basis and no proof fields", () => {
  const v = evaluateSourceConsent("zillow", {}, REVIEWED);
  const r = buildConsentRecord({
    teamId: "t1", leadId: "LEAD#+1555", phone: "+1555", source: "zillow",
    basis: v.basis, nowMs: 1_000,
  });
  assert.equal(r.consent_basis, "portal_inquiry_zillow");
  assert.equal("verbatim_consent" in r, false);
  assert.equal("consent_url" in r, false);
  assert.equal("consent_ip" in r, false);
});

// ── Drift guard: fub_lead_worker carries a byte-identical copy ───────────────
// Lambdas are zipped per-directory, so the module is duplicated (same precedent
// as consent.mjs / founders.mjs). A drifted copy is a silent policy split-brain
// between the two ingest paths — fail the build.
test("ingest/consent_policy.mjs and fub_lead_worker/consent_policy.mjs are identical", () => {
  const a = readFileSync(new URL("../lambda_src/ingest/consent_policy.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/fub_lead_worker/consent_policy.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});
