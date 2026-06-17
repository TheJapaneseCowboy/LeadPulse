/**
 * SESSION LAMBDA — exchange + logout.
 *   POST /v1/session/exchange  — OAuth code → cookies (login).
 *   POST /v1/session/logout    — clear cookies + revoke refresh tokens (logout).
 *
 * Two cookies are set on login, both Domain=.appointmentturn.com:
 *   at_session  — the ID token. HttpOnly (JS cannot read it). Used for API auth.
 *   at_auth=1   — a readable flag (NOT HttpOnly). Carries no token; lets the
 *                 marketing site show Log out vs Log in. Same 60-min expiry.
 * Logout clears BOTH.
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { CognitoIdentityProviderClient, AdminUserGlobalSignOutCommand } from "@aws-sdk/client-cognito-identity-provider";

const sm      = new SecretsManagerClient({});
const cognito = new CognitoIdentityProviderClient({});

// Env-aware. prod injects neither var (lambda.tf) → fallbacks resolve to the
// original prod literals (zero-diff); dev injects auth.dev / app.dev hosts so the
// hosted-UI code exchange targets the correct environment.
const TOKEN_ENDPOINT  = `${process.env.AUTH_BASE_URL ?? "https://auth.appointmentturn.com"}/oauth2/token`;
const REDIRECT_URI    = process.env.DASHBOARD_URL ?? "https://app.appointmentturn.com/dashboard";
const COOKIE_DOMAIN   = ".appointmentturn.com";
const SESSION_MAX_AGE = 3600;

let _cfg = null, _exp = 0;
async function getCognitoConfig() {
  if (Date.now() < _exp && _cfg) return _cfg;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }));
  _cfg = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _cfg;
}

// ── Cookie builders ──────────────────────────────────────────────────────────
const sessionCookie = (idToken) =>
  `at_session=${idToken}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; HttpOnly; SameSite=Lax`;
const authFlagCookie =
  `at_auth=1; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${SESSION_MAX_AGE}; Secure; SameSite=Lax`;   // readable
const clearSession =
  `at_session=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
const clearAuthFlag =
  `at_auth=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; SameSite=Lax`;

function json(status, body, cookies) {
  const out = { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  if (cookies) out.cookies = cookies;
  return out;
}

function readSessionCookie(event) {
  const c = event.headers?.cookie ?? event.headers?.Cookie ?? "";
  const m = c.match(/(?:^|;\s*)at_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

function decodeJwtPayload(token) {
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()); }
  catch { return null; }
}

// ── LOGOUT ────────────────────────────────────────────────────────────────────
async function logoutHandler(event) {
  const token = readSessionCookie(event);
  if (token) {
    const payload = decodeJwtPayload(token);
    const username = payload?.["cognito:username"] || payload?.username;
    if (username) {
      try {
        const cfg = await getCognitoConfig();
        const poolId = cfg.broker_pool_id || (cfg.broker_issuer ? cfg.broker_issuer.split("/").pop() : null);
        if (poolId) {
          await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: poolId, Username: username }));
          console.log(JSON.stringify({ level: "INFO", event: "GLOBAL_SIGNOUT", ts: Date.now() }));
        }
      } catch (err) {
        console.warn(JSON.stringify({ level: "WARN", event: "GLOBAL_SIGNOUT_FAILED", error: err.message, ts: Date.now() }));
      }
    }
  }
  return json(200, { ok: true }, [clearSession, clearAuthFlag]);
}

// ── EXCHANGE ──────────────────────────────────────────────────────────────────
async function exchangeHandler(event) {
  const { code } = JSON.parse(event.body ?? "{}");
  if (!code) return json(400, { error: "missing code" });

  const cfg = await getCognitoConfig();
  if (!cfg.broker_client_id) return json(500, { error: "client not configured" });

  const form = new URLSearchParams({
    grant_type:   "authorization_code",
    client_id:    cfg.broker_client_id,
    code,
    redirect_uri: REDIRECT_URI,
  });

  const res = await fetch(TOKEN_ENDPOINT, {
    method:  "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body:    form.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(JSON.stringify({ level: "ERROR", event: "TOKEN_EXCHANGE_FAILED", status: res.status, body: text, ts: Date.now() }));
    return json(400, { error: "exchange_failed" });
  }

  const tokens = await res.json();
  if (!tokens.id_token) return json(400, { error: "no_id_token" });

  console.log(JSON.stringify({ level: "INFO", event: "SESSION_ESTABLISHED", ts: Date.now() }));
  return json(200, { ok: true }, [sessionCookie(tokens.id_token), authFlagCookie]);
}

export const handler = async (event) => {
  try {
    const route = event.requestContext?.routeKey ?? "";
    if (route.includes("/logout")) return logoutHandler(event);
    return exchangeHandler(event);
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", event: "SESSION_ERROR", error: err.message, ts: Date.now() }));
    return json(500, { error: "internal" });
  }
};