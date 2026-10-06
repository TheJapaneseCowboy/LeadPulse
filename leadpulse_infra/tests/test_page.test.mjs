// code/website/test.html — internal lead-injection page contract.
// The page must inject leads the ingest consent policy ACCEPTS (registered
// source + form-capture proof) and must never carry credentials in the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CONSENT_SOURCE_POLICIES, evaluateSourceConsent } from "../lambda_src/ingest/consent_policy.mjs";

const html = readFileSync(new URL("../../code/website/test.html", import.meta.url), "utf8");

test("test page: no embedded Team ID or HMAC secret placeholders", () => {
  assert.equal(html.includes("__PASTE"), false, "credential placeholders must be gone");
  assert.equal(/HMAC_SECRET\s*:/.test(html), false, "no HMAC_SECRET config key");
  assert.ok(/id="secret"[^>]*type="password"|type="password"[^>]*id="secret"/.test(html), "secret is a password field");
  assert.ok(html.includes("sessionStorage"), "credentials live in sessionStorage only");
});

test("test page: lead source is a registered proof_required source with proof fields", () => {
  const m = html.match(/source:\s*"([^"]+)"/);
  assert.ok(m, "payload has a source");
  assert.ok(CONSENT_SOURCE_POLICIES[m[1]], `source "${m[1]}" must be registered`);
  assert.equal(CONSENT_SOURCE_POLICIES[m[1]].enabled, true);
  assert.ok(/consent_text:\s*consentText/.test(html), "verbatim consent text is sent");
  assert.ok(/consent_url:\s*location\.href/.test(html), "capture URL is sent");
  const consentCopy = html.match(/id="consent-text">([^<]+)</)[1];
  const verdict = evaluateSourceConsent(m[1], { verbatim: consentCopy, url: "https://dev.appointmentturn.com/test.html" });
  assert.equal(verdict.allow, true, JSON.stringify(verdict));
});

test("test page: API host follows the page host (dev → api.dev)", () => {
  assert.ok(html.includes('"https://api.dev.appointmentturn.com"'), "dev API base present");
  assert.ok(html.includes('"https://api.appointmentturn.com"'), "prod API base present");
  assert.ok(/IS_DEV\s*\?/.test(html), "selection is gated on the page host");
});

test("test page: inert on any non-dev host (prod gets the same file, never a working form)", () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const gateAt = script.indexOf("if (!IS_DEV) {");
  assert.ok(gateAt > 0, "a non-dev gate exists");
  assert.ok(gateAt < script.indexOf("addEventListener(\"submit\""), "the gate runs before the form is wired");
  assert.ok(/if \(!IS_DEV\) \{[\s\S]*?return;\s*\}/.test(script), "the gate returns before any handler is bound");
  // The deploy script must still keep the file out of the prod bucket.
  const deploy = readFileSync(new URL("../../tooling_test_scripts/deploy_frontend.sh", import.meta.url), "utf8");
  assert.ok(/--exclude "test\.html"/.test(deploy), "deploy_frontend.sh excludes test.html from prod");
});

test("test page: the inline script parses", async () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  // Must at least be syntactically valid JS; bind the handful of browser globals.
  assert.doesNotThrow(() => new Function("document", "location", "sessionStorage", "crypto", "fetch", "TextEncoder", script));
});
