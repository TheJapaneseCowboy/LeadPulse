/**
 * Pure FUB OAuth callback helpers — node builtins only (Buffer, URLSearchParams),
 * so they are unit-testable in CI without an npm install AND get bundled into the
 * fub_oauth_callback zip alongside index.mjs. The AWS SDK and fetch live in index.mjs.
 */

/** Validate the redirect query. Returns an error reason string, or null if OK. */
export function validateCallbackParams({ code, state, response } = {}) {
  if (!state || !code) return "missing_params";
  if (response && response !== "approved") return "denied";
  return null;
}

/** Is the stored one-time CSRF state past its expiry? */
export function isStateExpired(expiresAtS, nowS) {
  const exp = Number(expiresAtS);
  return !!exp && nowS > exp;
}

/** "Basic base64(id:secret)" for the FUB token endpoint. */
export function basicAuthHeader(id, secret = "") {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

/** Form body for the authorization_code → tokens exchange. */
export function buildTokenExchangeForm({ code, redirectUri, state }) {
  return new URLSearchParams({
    grant_type:   "authorization_code",
    code,
    redirect_uri: redirectUri,
    state,
  }).toString();
}

/** Shape a token-endpoint response into the stored credential object. */
export function credsFromTokenResponse(tok, nowS) {
  const creds = {
    access_token: tok.access_token,
    token_type:   tok.token_type || "Bearer",
    scope:        tok.scope || "",
    obtained_at:  nowS,
  };
  if (tok.refresh_token) creds.refresh_token = tok.refresh_token;
  if (tok.expires_in)    creds.expires_at    = nowS + Number(tok.expires_in);
  return creds;
}
