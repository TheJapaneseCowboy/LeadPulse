import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chooseFubAuthMethod, isFubTokenExpired, basicAuthHeader,
  buildFubHeaders, buildRefreshForm, mergeRefreshedCreds,
} from "../lambda_src/crm_sync/fub.mjs";

function decodeBasic(header) {
  return Buffer.from(header.replace(/^Basic /, ""), "base64").toString("utf8");
}

// ── chooseFubAuthMethod ──────────────────────────────────────────────────────
test("chooseFubAuthMethod: explicit oauth", () => {
  assert.equal(chooseFubAuthMethod({ fub_auth_method: "oauth" }), "oauth");
});
test("chooseFubAuthMethod: explicit api_key", () => {
  assert.equal(chooseFubAuthMethod({ fub_auth_method: "api_key", fub_api_key: "fka_x" }), "api_key");
});
test("chooseFubAuthMethod: infers api_key from stored key when no method", () => {
  assert.equal(chooseFubAuthMethod({ fub_api_key: "fka_x" }), "api_key");
});
test("chooseFubAuthMethod: defaults to oauth when nothing set", () => {
  assert.equal(chooseFubAuthMethod({}), "oauth");
  assert.equal(chooseFubAuthMethod(undefined), "oauth");
});

// ── isFubTokenExpired ────────────────────────────────────────────────────────
test("isFubTokenExpired: no expiry known → treated as valid", () => {
  assert.equal(isFubTokenExpired({}, 1000, 60), false);
  assert.equal(isFubTokenExpired({ access_token: "a" }, 1000, 60), false);
});
test("isFubTokenExpired: still valid", () => {
  assert.equal(isFubTokenExpired({ expires_at: 2000 }, 1000, 60), false);
});
test("isFubTokenExpired: expired", () => {
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 1500, 0), true);
});
test("isFubTokenExpired: within refresh buffer → treated as expired", () => {
  // expires at 1000, now 950, buffer 120 → 950 >= 1000-120(=880) → true
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 950, 120), true);
  // now 800 is before the buffer window (800 < 880) → false
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 800, 120), false);
});

// ── basicAuthHeader ──────────────────────────────────────────────────────────
test("basicAuthHeader: encodes id:secret", () => {
  assert.equal(decodeBasic(basicAuthHeader("cid", "csecret")), "cid:csecret");
});
test("basicAuthHeader: api-key style (blank password)", () => {
  assert.equal(decodeBasic(basicAuthHeader("fka_abc")), "fka_abc:");
});

// ── buildFubHeaders ──────────────────────────────────────────────────────────
test("buildFubHeaders: oauth uses Bearer, no X-System unless provided", () => {
  const h = buildFubHeaders({ method: "oauth", accessToken: "AT" });
  assert.equal(h.Authorization, "Bearer AT");
  assert.equal(h["Content-Type"], "application/json");
  assert.equal("X-System" in h, false);
  assert.equal("X-System-Key" in h, false);
});
test("buildFubHeaders: oauth includes X-System only when present", () => {
  const h = buildFubHeaders({ method: "oauth", accessToken: "AT", sysName: "AppointmentTurn", sysKey: "K" });
  assert.equal(h["X-System"], "AppointmentTurn");
  assert.equal(h["X-System-Key"], "K");
});
test("buildFubHeaders: api_key uses Basic + default X-System", () => {
  const h = buildFubHeaders({ method: "api_key", apiKey: "fka_abc" });
  assert.equal(decodeBasic(h.Authorization), "fka_abc:");
  assert.equal(h["X-System"], "LeadPulse AI");
  assert.equal(h["X-System-Key"], "fka_abc");
});

// ── buildRefreshForm ─────────────────────────────────────────────────────────
test("buildRefreshForm: refresh_token grant body", () => {
  const p = new URLSearchParams(buildRefreshForm("RT"));
  assert.equal(p.get("grant_type"), "refresh_token");
  assert.equal(p.get("refresh_token"), "RT");
});

// ── mergeRefreshedCreds ──────────────────────────────────────────────────────
test("mergeRefreshedCreds: keeps prior refresh_token when FUB omits it", () => {
  const c = mergeRefreshedCreds({ access_token: "A2", expires_in: 3600 }, { refresh_token: "R1", scope: "s" }, 1000);
  assert.equal(c.access_token, "A2");
  assert.equal(c.refresh_token, "R1");
  assert.equal(c.token_type, "Bearer");
  assert.equal(c.scope, "s");
  assert.equal(c.obtained_at, 1000);
  assert.equal(c.expires_at, 4600);
});
test("mergeRefreshedCreds: rotates refresh_token when FUB returns a new one", () => {
  const c = mergeRefreshedCreds({ access_token: "A2", refresh_token: "R2" }, { refresh_token: "R1" }, 1000);
  assert.equal(c.refresh_token, "R2");
  assert.equal("expires_at" in c, false); // no expires_in → omit
});
