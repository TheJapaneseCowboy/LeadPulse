/**
 * Pure FUB token/header helpers for the inbound worker — node builtins only,
 * so they unit-test in CI and bundle alongside index.mjs. Mirrors the semantics
 * of crm_sync/fub.mjs (kept local because Lambda zips are per-function).
 */

/** True if the access token is expired or within `bufferS` of expiry. */
export function isFubTokenExpired(creds, nowS, bufferS = 0) {
  const exp = Number(creds?.expires_at);
  if (!exp) return false; // unknown expiry → treat as valid, rely on 401-retry
  return nowS >= exp - Number(bufferS || 0);
}

/** "Basic base64(id:secret)" for the FUB token endpoint. */
export function basicAuthHeader(id, secret = "") {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

/** Form body for a refresh_token grant. */
export function buildRefreshForm(refreshToken) {
  return new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString();
}

/** Merge a refreshed token response over the prior creds (keep refresh_token if FUB omits one). */
export function mergeRefreshedCreds(tok, prior, nowS) {
  const creds = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || prior?.refresh_token,
    token_type: tok.token_type || "Bearer",
    scope: tok.scope ?? prior?.scope ?? "",
    obtained_at: nowS,
  };
  if (!creds.refresh_token) delete creds.refresh_token;
  if (tok.expires_in) creds.expires_at = nowS + Number(tok.expires_in);
  return creds;
}

/** Authenticated read headers for the FUB data API (Bearer + optional X-System). */
export function buildBearerHeaders({ accessToken, sysName, sysKey }) {
  const h = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (sysName) h["X-System"] = sysName;
  if (sysKey) h["X-System-Key"] = sysKey;
  return h;
}
