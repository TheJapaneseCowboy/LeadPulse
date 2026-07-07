import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toE164, validateProfile, welcomeSmsBody, welcomeSmsFrom, MIN_PASSWORD_LEN,
} from "../lambda_src/onboarding/profile.mjs";

// KAN-29: onboarding capture contract (email/phone/password) + welcome SMS
// composition — extracted verbatim from onboarding/index.mjs so the exact
// error codes the SPA relies on are locked down in CI.

const GOOD = { email: "Broker@Example.COM ", name: " Pat Broker ", phone: "(555) 123-4567", password: "correct-horse-battery" };

// ── E.164 normalization ──────────────────────────────────────────────────────
test("toE164: 10-digit US number gets +1", () => {
  assert.equal(toE164("(555) 123-4567"), "+15551234567");
});

test("toE164: 11-digit with leading 1", () => {
  assert.equal(toE164("1 555 123 4567"), "+15551234567");
});

test("toE164: already E.164 is idempotent (international preserved)", () => {
  assert.equal(toE164("+15551234567"), "+15551234567");
  assert.equal(toE164("+36301234567"), "+36301234567");
});

test("toE164: empty/garbage → empty string", () => {
  assert.equal(toE164(""), "");
  assert.equal(toE164("call me"), "");
});

// ── Validation: same checks, same order, same error codes as before ─────────
test("validateProfile: happy path normalizes email/name and returns E.164 phone", () => {
  const v = validateProfile(GOOD);
  assert.equal(v.ok, true);
  assert.equal(v.email, "broker@example.com");
  assert.equal(v.name, "Pat Broker");
  assert.equal(v.phone, "(555) 123-4567");
  assert.equal(v.phoneE164, "+15551234567");
});

test("validateProfile: error codes and precedence (email → name → phone → password)", () => {
  assert.equal(validateProfile({ ...GOOD, email: "nope" }).error, "invalid_email");
  assert.equal(validateProfile({ ...GOOD, email: "nope", name: "" }).error, "invalid_email"); // email checked first
  assert.equal(validateProfile({ ...GOOD, name: "  " }).error, "missing_name");
  assert.equal(validateProfile({ ...GOOD, phone: "555-1234" }).error, "invalid_phone");
  assert.equal(validateProfile({ ...GOOD, password: "short" }).error, "weak_password");
  assert.equal(validateProfile({}).error, "invalid_email");
});

test("validateProfile: password boundary at the Cognito pool minimum (12)", () => {
  assert.equal(MIN_PASSWORD_LEN, 12);
  assert.equal(validateProfile({ ...GOOD, password: "x".repeat(11) }).error, "weak_password");
  assert.equal(validateProfile({ ...GOOD, password: "x".repeat(12) }).ok, true);
});

// ── Welcome SMS composition ──────────────────────────────────────────────────
test("welcomeSmsBody: first name only + mandatory opt-out notice", () => {
  assert.equal(
    welcomeSmsBody("Pat Broker"),
    "Welcome to AppointmentTurn, Pat! Your account is ready. Reply STOP to opt out.",
  );
  assert.equal(
    welcomeSmsBody(""),
    "Welcome to AppointmentTurn! Your account is ready. Reply STOP to opt out.",
  );
});

test("welcomeSmsFrom: platform number first, team number fallback, else null", () => {
  assert.equal(welcomeSmsFrom({ platform_number: "+18005550100" }, { twilio_number: "+15550001111" }), "+18005550100");
  assert.equal(welcomeSmsFrom({}, { twilio_number: "+15550001111" }), "+15550001111");
  assert.equal(welcomeSmsFrom({}, {}), null);
  assert.equal(welcomeSmsFrom(undefined, undefined), null);
});
