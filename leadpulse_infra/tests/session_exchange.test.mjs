import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COOKIE_DOMAIN, SESSION_MAX_AGE, isValidCodeVerifier, buildTokenForm,
  sessionCookie, authFlagCookie, clearSession, clearAuthFlag, clearPkce, readSessionCookie,
} from "../lambda_src/session_exchange/session.mjs";

const VERIFIER_43 = "a".repeat(43);

// ── PKCE verifier shape (RFC 7636 §4.1) ──────────────────────────────────────
test("isValidCodeVerifier: accepts 43–128 chars of the unreserved charset only", () => {
  assert.equal(isValidCodeVerifier(VERIFIER_43), true);
  assert.equal(isValidCodeVerifier("A-z0._~".repeat(18) + "ab"), true);    // 128 chars
  assert.equal(isValidCodeVerifier("a".repeat(42)), false);                // too short
  assert.equal(isValidCodeVerifier("a".repeat(129)), false);               // too long
  assert.equal(isValidCodeVerifier("a".repeat(42) + "+"), false);          // '+' not unreserved
  assert.equal(isValidCodeVerifier("a".repeat(42) + "="), false);          // std-b64 padding
  assert.equal(isValidCodeVerifier(""), false);
  assert.equal(isValidCodeVerifier(undefined), false);
  assert.equal(isValidCodeVerifier(null), false);
  assert.equal(isValidCodeVerifier(42), false);
});

// ── Token form ───────────────────────────────────────────────────────────────
test("buildTokenForm: authorization_code grant carries code_verifier", () => {
  const form = buildTokenForm({ clientId: "cid", code: "authcode", codeVerifier: VERIFIER_43, redirectUri: "https://app.appointmentturn.com/dashboard" });
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("client_id"), "cid");
  assert.equal(form.get("code"), "authcode");
  assert.equal(form.get("redirect_uri"), "https://app.appointmentturn.com/dashboard");
  assert.equal(form.get("code_verifier"), VERIFIER_43);
  assert.equal(form.has("client_secret"), false);
});
test("buildTokenForm: fails closed without a valid verifier (PKCE is mandatory)", () => {
  const base = { clientId: "cid", code: "authcode", redirectUri: "https://x" };
  assert.throws(() => buildTokenForm({ ...base }), /code_verifier/);
  assert.throws(() => buildTokenForm({ ...base, codeVerifier: "short" }), /code_verifier/);
  assert.throws(() => buildTokenForm({ code: "c", redirectUri: "r", codeVerifier: VERIFIER_43 }), /required/);
});

// ── Cookie strings ───────────────────────────────────────────────────────────
test("session cookie: HttpOnly, Secure, scoped to the apex domain, 1h", () => {
  const c = sessionCookie("tok.en.x");
  assert.ok(c.startsWith("at_session=tok.en.x;"));
  assert.match(c, /Domain=\.appointmentturn\.com/);
  assert.match(c, /Max-Age=3600/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Lax/);
  assert.equal(COOKIE_DOMAIN, ".appointmentturn.com");
  assert.equal(SESSION_MAX_AGE, 3600);
});
test("auth flag cookie is JS-readable (no HttpOnly) with the same lifetime", () => {
  assert.doesNotMatch(authFlagCookie, /HttpOnly/);
  assert.match(authFlagCookie, /^at_auth=1;/);
  assert.match(authFlagCookie, /Max-Age=3600/);
});
test("clear cookies: Max-Age=0 on the same Domain/Path so the browser actually drops them", () => {
  for (const [name, c] of [["at_session", clearSession], ["at_auth", clearAuthFlag], ["at_pkce", clearPkce]]) {
    assert.ok(c.startsWith(`${name}=;`), c);
    assert.match(c, /Domain=\.appointmentturn\.com/);
    assert.match(c, /Path=\//);
    assert.match(c, /Max-Age=0/);
  }
  assert.match(clearSession, /HttpOnly/);
  assert.doesNotMatch(clearPkce, /HttpOnly/);     // must match how the SPA set it, or the clear is ignored
});

// ── Cookie header parsing ────────────────────────────────────────────────────
test("readSessionCookie: finds at_session among other cookies, either header casing, decoded", () => {
  assert.equal(readSessionCookie({ cookie: "at_auth=1; at_session=abc.def; other=1" }), "abc.def");
  assert.equal(readSessionCookie({ Cookie: "at_session=abc%2Edef" }), "abc.def");
  assert.equal(readSessionCookie({ cookie: "xat_session=nope; at_session=yes" }), "yes");
  assert.equal(readSessionCookie({ cookie: "xat_session=nope" }), "");
  assert.equal(readSessionCookie({}), "");
  assert.equal(readSessionCookie(), "");
});

// ── Drift guard: session_exchange carries a byte-identical copy of the JWT verifier ─
// Each function ships as its own zip, so the authorizer's auth.mjs is copied into
// session_exchange/. A drifted copy would let logout / exchange trust a token the
// authorizer would reject (or vice versa) — fail the build.
test("auth.mjs: authorizer and session_exchange copies are byte-identical", () => {
  const a = readFileSync(new URL("../lambda_src/authorizer/auth.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../lambda_src/session_exchange/auth.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});

// ── UI ↔ backend PKCE contract ───────────────────────────────────────────────
// The SPA must send code_challenge on authorize and post code_verifier to the
// exchange; the exchange must require it. Either side drifting = login outage.
test("dashboard SPA and session_exchange agree on the PKCE contract", () => {
  const html    = readFileSync(new URL("../../code/dashboard/index.html", import.meta.url), "utf8");
  const backend = readFileSync(new URL("../lambda_src/session_exchange/index.mjs", import.meta.url), "utf8");
  assert.match(html, /code_challenge_method=S256/);
  assert.match(html, /code_verifier/);
  assert.match(html, /at_pkce/);
  assert.match(backend, /code_verifier/);
  assert.match(backend, /pkce_required/);
  assert.match(backend, /clearPkce/);
});
test("marketing site never links to the hosted UI directly (login must start the PKCE flow)", () => {
  for (const rel of ["../../code/website/index.html", "../../code/website/subpages/solo.html",
                     "../../code/website/subpages/team.html", "../../code/website/subpages/brokerage.html",
                     "../../code/website/script/auth-nav.js"]) {
    const s = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(s, /oauth2\/authorize/, rel);
  }
});
