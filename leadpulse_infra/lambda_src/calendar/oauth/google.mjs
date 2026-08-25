/**
 * Pure Google OAuth helpers for the calendar connect flow (KAN-17) — node
 * builtins only (URLSearchParams), unit-testable in CI and bundled with index.mjs.
 *
 * Scopes (Google-verification minimal — 2026-08-24, readonly was rejected as
 * over-broad and is NOT needed: the app's only reads are freeBusy queries):
 *   calendar.freebusy — availability windows for slot proposals (non-sensitive)
 *   calendar.events   — create/update/delete ONLY the showing events we book
 */
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.events",
];

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * Consent URL. access_type=offline + prompt=consent guarantee a refresh_token
 * (Google only returns one on first consent otherwise).
 */
export function buildAuthorizeUrl({ clientId, redirectUri, state, scopes = GOOGLE_SCOPES }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${GOOGLE_AUTH_URL}?${q.toString()}`;
}

/** Form body for the authorization_code → tokens exchange. */
export function buildTokenExchangeForm({ code, clientId, clientSecret, redirectUri }) {
  return new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  }).toString();
}

/** Form body for a refresh_token grant (server-to-server; works while agent offline). */
export function buildRefreshForm({ refreshToken, clientId, clientSecret }) {
  return new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
  }).toString();
}

/** Shape a token-endpoint response into stored credentials. */
export function credsFromTokenResponse(tok, nowS) {
  const creds = {
    access_token: tok.access_token,
    token_type: tok.token_type || "Bearer",
    scope: tok.scope || "",
    obtained_at: nowS,
  };
  if (tok.refresh_token) creds.refresh_token = tok.refresh_token;
  if (tok.expires_in) creds.expires_at = nowS + Number(tok.expires_in);
  return creds;
}

/** Merge a refreshed response over prior creds (Google omits refresh_token on refresh). */
export function mergeRefreshedCreds(tok, prior, nowS) {
  const creds = credsFromTokenResponse(tok, nowS);
  if (!creds.refresh_token && prior?.refresh_token) creds.refresh_token = prior.refresh_token;
  return creds;
}

/** Is the stored one-time CSRF state past its expiry? */
export function isStateExpired(expiresAtS, nowS) {
  const exp = Number(expiresAtS);
  return !!exp && nowS > exp;
}

/** Validate the callback query. Returns an error reason or null. */
export function validateCallback({ code, state, error } = {}) {
  if (error) return "denied";
  if (!code || !state) return "missing_params";
  return null;
}
