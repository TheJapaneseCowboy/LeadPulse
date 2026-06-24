import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAuthorizeUrl, buildTokenExchangeForm, buildRefreshForm,
  credsFromTokenResponse, mergeRefreshedCreds, isStateExpired, validateCallback,
  GOOGLE_SCOPES,
} from "../lambda_src/calendar/oauth/google.mjs";

test("buildAuthorizeUrl: offline access + consent + scopes + state", () => {
  const url = new URL(buildAuthorizeUrl({ clientId: "cid", redirectUri: "https://api/cb", state: "st" }));
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  const p = url.searchParams;
  assert.equal(p.get("client_id"), "cid");
  assert.equal(p.get("redirect_uri"), "https://api/cb");
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("access_type"), "offline");
  assert.equal(p.get("prompt"), "consent");
  assert.equal(p.get("state"), "st");
  assert.equal(p.get("scope"), GOOGLE_SCOPES.join(" "));
});

test("buildTokenExchangeForm: authorization_code grant", () => {
  const p = new URLSearchParams(buildTokenExchangeForm({ code: "C", clientId: "cid", clientSecret: "sec", redirectUri: "https://api/cb" }));
  assert.equal(p.get("grant_type"), "authorization_code");
  assert.equal(p.get("code"), "C");
  assert.equal(p.get("client_id"), "cid");
  assert.equal(p.get("client_secret"), "sec");
  assert.equal(p.get("redirect_uri"), "https://api/cb");
});

test("buildRefreshForm: refresh_token grant", () => {
  const p = new URLSearchParams(buildRefreshForm({ refreshToken: "RT", clientId: "cid", clientSecret: "sec" }));
  assert.equal(p.get("grant_type"), "refresh_token");
  assert.equal(p.get("refresh_token"), "RT");
});

test("credsFromTokenResponse: full + expiry", () => {
  const c = credsFromTokenResponse({ access_token: "AT", refresh_token: "RT", expires_in: 3600, scope: "s", token_type: "Bearer" }, 1000);
  assert.equal(c.access_token, "AT");
  assert.equal(c.refresh_token, "RT");
  assert.equal(c.expires_at, 4600);
  assert.equal(c.obtained_at, 1000);
});

test("mergeRefreshedCreds: keeps prior refresh_token when Google omits it", () => {
  const c = mergeRefreshedCreds({ access_token: "A2", expires_in: 3600 }, { refresh_token: "R1" }, 2000);
  assert.equal(c.access_token, "A2");
  assert.equal(c.refresh_token, "R1");
  assert.equal(c.expires_at, 5600);
});

test("isStateExpired", () => {
  assert.equal(isStateExpired(1000, 1001), true);
  assert.equal(isStateExpired(1000, 999), false);
  assert.equal(isStateExpired(0, 5000), false);
});

test("validateCallback", () => {
  assert.equal(validateCallback({ code: "c", state: "s" }), null);
  assert.equal(validateCallback({ state: "s" }), "missing_params");
  assert.equal(validateCallback({ error: "access_denied" }), "denied");
});
