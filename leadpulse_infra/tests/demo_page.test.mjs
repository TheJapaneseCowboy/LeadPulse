// code/website/demo.html — public demo listing page contract: no credentials,
// the consent text the server expects, the demo header, dev-only gate, the
// visitor token kept client-side, and the prod deploy exclusion.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEMO_CONSENT_TEXT, DEMO_LISTING } from "../lambda_src/ingest/demo.mjs";

const html   = readFileSync(new URL("../../code/website/demo.html", import.meta.url), "utf8");
const deploy = readFileSync(new URL("../../tooling_test_scripts/deploy_frontend.sh", import.meta.url), "utf8");
const decode = (s) => s.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

test("demo page: no HMAC secret, no Setup panel, no password field", () => {
  assert.equal(/x-webhook-signature|hmacHex|crypto\.subtle/i.test(html), false, "nothing signature-related in the page");
  assert.equal(/id="secret"|id="team"|<summary>Setup/.test(html), false, "no Setup panel");
  assert.equal(html.includes('type="password"'), false);
  assert.equal(html.includes("sessionStorage"), false);
});
test("demo page: the consent text shown equals the server's DEMO_CONSENT_TEXT verbatim", () => {
  const shown = decode(html.match(/id="consent-text">([^<]+)</)[1]);
  assert.equal(shown, DEMO_CONSENT_TEXT);
  assert.match(DEMO_CONSENT_TEXT, /STOP/);
  assert.match(DEMO_CONSENT_TEXT, /not a real listing/i);
  assert.ok(/consent_text:\s*consentText/.test(html), "verbatim text is sent");
  assert.ok(/consent_url:\s*location\.href/.test(html), "capture URL is sent");
  assert.ok(/consent:\s*true/.test(html));
});
test("demo page: posts to the ingest route with ?demo=1 and ONLY CORS-safe headers (apigateway.tf allow_headers), status reads with phone + token", () => {
  assert.ok(/\/v1\/webhook\/ingest\/" \+ encodeURIComponent\(CONFIG\.DEMO_TEAM_ID\) \+ "\?demo=1"/.test(html));
  assert.equal(html.includes("x-demo-request"), false, "a custom header fails the API's CORS preflight");
  const tf = readFileSync(new URL("../apigateway.tf", import.meta.url), "utf8");
  const allowed = tf.match(/allow_headers\s*=\s*\[([^\]]*)\]/)[1].match(/"[^"]+"/g).map((h) => h.replace(/"/g, "").toLowerCase());
  for (const m of html.matchAll(/headers:\s*\{([^}]*)\}/g)) {
    for (const h of m[1].match(/"[^"]+"(?=\s*:)/g) ?? []) {
      assert.ok(allowed.includes(h.replace(/"/g, "").toLowerCase()), `header ${h} is not in the API CORS allow-list`);
    }
  }
  assert.ok(/DEMO_TEAM_ID:\s*"TEAM-[A-Za-z0-9-]+"/.test(html), "the dev demo tenant id is a constant");
  assert.ok(/action:\s*"status",\s*phone:\s*m\.phone,\s*token:\s*m\.token/.test(html));
  assert.ok(html.includes("localStorage.setItem(MINE_KEY"), "token kept client-side");
  assert.equal(/property_address|price:/.test(html.slice(html.indexOf("var payload"))), false, "listing never sent by the client");
});
test("demo page: dev-host gate and API host follow the page host", () => {
  assert.ok(/IS_DEV = \/\^dev\\\.\/\.test\(location\.hostname\)/.test(html));
  assert.ok(html.includes("This page is only available on the dev site."));
  assert.ok(html.includes('"https://api.dev.appointmentturn.com"'));
  assert.ok(html.includes('<meta name="robots" content="noindex, nofollow" />'));
});
test("demo page: displayed listing matches the server default (what the AI opens with)", () => {
  assert.ok(html.includes(`address: "${DEMO_LISTING.address}"`));
  assert.ok(html.includes(`price:   "${DEMO_LISTING.price}"`));
});
test("demo page: never synced to the prod bucket (deploy_frontend.sh excludes it next to test.html)", () => {
  const prodBlock = deploy.slice(deploy.indexOf('if [ "$ENV" = "prod" ]'), deploy.indexOf("else"));
  assert.ok(prodBlock.includes('--exclude "test.html"'));
  assert.ok(prodBlock.includes('--exclude "demo.html"'));
});
test("demo page: every server error code has a visitor-facing message", () => {
  for (const code of ["invalid_phone", "consent_required", "consent_text_mismatch", "invalid_consent_url", "phone_cooldown", "ip_limit", "demo_busy", "demo_not_available", "body_too_large", "invalid_json", "server_error"]) {
    assert.ok(new RegExp(`${code}:\\s*\\[`).test(html), code);
  }
});
