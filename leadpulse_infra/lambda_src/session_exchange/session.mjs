/**
 * Pure session helpers (launch hardening) — node builtins only, unit-tested in
 * tests/session_exchange.test.mjs.
 *
 *   • PKCE: the token exchange REQUIRES `code_verifier` (RFC 7636 §4.1 charset,
 *     43–128 chars). The dashboard SPA generates verifier + state, keeps them in
 *     a short-lived `at_pkce` cookie on .appointmentturn.com, sends
 *     code_challenge=S256 on /oauth2/authorize and posts the verifier here. A
 *     stolen authorization code is useless without it.
 *   • Cookies: the exact Set-Cookie strings are built here so the login and
 *     onboarding auto-login paths cannot drift.
 */
export const COOKIE_DOMAIN   = ".appointmentturn.com";
export const SESSION_MAX_AGE = 3600;

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** RFC 7636 code_verifier shape check (fail closed on anything else). */
export function isValidCodeVerifier(v) {
  return typeof v === "string" && VERIFIER_RE.test(v);
}

/** Body of the Cognito /oauth2/token request for the authorization-code + PKCE grant. */
export function buildTokenForm({ clientId, code, codeVerifier, redirectUri }) {
  if (!clientId || !code || !redirectUri) throw new Error("clientId, code, redirectUri required");
  if (!isValidCodeVerifier(codeVerifier)) throw new Error("invalid code_verifier");
  return new URLSearchParams({
    grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirectUri, code_verifier: codeVerifier,
  });
}

export const sessionCookie = (idToken) =>
  `at_session=${idToken}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; HttpOnly; SameSite=Lax`;
export const authFlagCookie =
  `at_auth=1; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; SameSite=Lax`;   // readable flag
export const clearSession =
  `at_session=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
export const clearAuthFlag =
  `at_auth=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; SameSite=Lax`;
/** The SPA's PKCE cookie is consumed by the exchange — always clear it on the way out. */
export const clearPkce =
  `at_pkce=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; SameSite=Lax`;

/** `at_session` from the Cookie header (either casing), decoded. */
export function readSessionCookie(headers = {}) {
  const c = headers.cookie ?? headers.Cookie ?? "";
  const m = String(c).match(/(?:^|;\s*)at_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
