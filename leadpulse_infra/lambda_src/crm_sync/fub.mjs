/**
 * Pure Follow Up Boss auth / credential helpers — node builtins only
 * (Buffer, URLSearchParams), so they are unit-testable in CI without an
 * npm install AND get bundled into the crm_sync zip alongside index.mjs.
 * The AWS SDK and fetch calls stay in index.mjs.
 */

/** Which credential does this tenant use to talk to FUB? */
export function chooseFubAuthMethod(team) {
  return team?.fub_auth_method ?? (team?.fub_api_key ? "api_key" : "oauth");
}

/**
 * Is the stored access token expired, or within `bufferS` of expiring?
 * No known expiry → treated as valid (we rely on the 401-retry as a backstop).
 */
export function isFubTokenExpired(creds, nowS, bufferS = 0) {
  const exp = Number(creds?.expires_at);
  if (!exp) return false;
  return nowS >= exp - bufferS;
}

/** "Basic base64(id:secret)" — used for the token endpoint and api-key auth. */
export function basicAuthHeader(id, secret = "") {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

/** Build FUB request headers for the chosen auth method. */
export function buildFubHeaders({ method, accessToken, apiKey, sysName, sysKey }) {
  if (method === "oauth") {
    const h = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
    if (sysName) h["X-System"] = sysName;
    if (sysKey) h["X-System-Key"] = sysKey;
    return h;
  }
  return {
    Authorization:  basicAuthHeader(apiKey),
    "Content-Type": "application/json",
    "X-System":     sysName || "LeadPulse AI",
    "X-System-Key": apiKey,
  };
}

/** Form body for a refresh_token grant. */
export function buildRefreshForm(refreshToken) {
  return new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString();
}

/**
 * Merge a token-endpoint response into the stored credential shape.
 * FUB may or may not rotate the refresh token; keep the prior one if absent.
 */
export function mergeRefreshedCreds(tok, prevCreds, nowS) {
  const updated = {
    access_token:  tok.access_token,
    refresh_token: tok.refresh_token || prevCreds?.refresh_token,
    token_type:    tok.token_type || "Bearer",
    scope:         tok.scope ?? prevCreds?.scope ?? "",
    obtained_at:   nowS,
  };
  if (tok.expires_in) updated.expires_at = nowS + Number(tok.expires_in);
  return updated;
}
