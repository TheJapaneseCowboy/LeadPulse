import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateCallbackParams, isStateExpired, basicAuthHeader,
  buildTokenExchangeForm, credsFromTokenResponse,
} from "../lambda_src/fub_oauth_callback/oauth.mjs";

function decodeBasic(header) {
  return Buffer.from(header.replace(/^Basic /, ""), "base64").toString("utf8");
}

// ── validateCallbackParams ───────────────────────────────────────────────────
test("validateCallbackParams: missing code or state", () => {
  assert.equal(validateCallbackParams({ state: "s" }), "missing_params");
  assert.equal(validateCallbackParams({ code: "c" }), "missing_params");
  assert.equal(validateCallbackParams({}), "missing_params");
  assert.equal(validateCallbackParams(undefined), "missing_params");
});
test("validateCallbackParams: denied when response not approved", () => {
  assert.equal(validateCallbackParams({ code: "c", state: "s", response: "denied" }), "denied");
});
test("validateCallbackParams: ok when code+state present (response optional/approved)", () => {
  assert.equal(validateCallbackParams({ code: "c", state: "s" }), null);
  assert.equal(validateCallbackParams({ code: "c", state: "s", response: "approved" }), null);
});

// ── isStateExpired ───────────────────────────────────────────────────────────
test("isStateExpired: zero/undefined expiry is not expired", () => {
  assert.equal(isStateExpired(0, 1000), false);
  assert.equal(isStateExpired(undefined, 1000), false);
});
test("isStateExpired: now past expiry", () => {
  assert.equal(isStateExpired(1000, 1001), true);
  assert.equal(isStateExpired(1000, 1000), false); // exactly at expiry is still valid
  assert.equal(isStateExpired(1000, 999), false);
});

// ── basicAuthHeader ──────────────────────────────────────────────────────────
test("basicAuthHeader: encodes client_id:client_secret", () => {
  assert.equal(decodeBasic(basicAuthHeader("cid", "csec")), "cid:csec");
});

// ── buildTokenExchangeForm ───────────────────────────────────────────────────
test("buildTokenExchangeForm: authorization_code grant with all params", () => {
  const p = new URLSearchParams(buildTokenExchangeForm({ code: "AUTHCODE", redirectUri: "https://api.dev/redirect", state: "ST" }));
  assert.equal(p.get("grant_type"), "authorization_code");
  assert.equal(p.get("code"), "AUTHCODE");
  assert.equal(p.get("redirect_uri"), "https://api.dev/redirect");
  assert.equal(p.get("state"), "ST");
});

// ── credsFromTokenResponse ───────────────────────────────────────────────────
test("credsFromTokenResponse: full response with refresh + expiry", () => {
  const c = credsFromTokenResponse({ access_token: "AT", refresh_token: "RT", token_type: "Bearer", scope: "x", expires_in: 3600 }, 1000);
  assert.equal(c.access_token, "AT");
  assert.equal(c.refresh_token, "RT");
  assert.equal(c.token_type, "Bearer");
  assert.equal(c.scope, "x");
  assert.equal(c.obtained_at, 1000);
  assert.equal(c.expires_at, 4600);
});
test("credsFromTokenResponse: defaults + omits absent optional fields", () => {
  const c = credsFromTokenResponse({ access_token: "AT" }, 500);
  assert.equal(c.token_type, "Bearer");
  assert.equal(c.scope, "");
  assert.equal(c.obtained_at, 500);
  assert.equal("refresh_token" in c, false);
  assert.equal("expires_at" in c, false);
});
