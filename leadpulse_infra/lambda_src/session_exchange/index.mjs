/**
 * SESSION LAMBDA — exchange + logout.
 *   POST /v1/session/exchange  — OAuth code + PKCE verifier → cookies (login).
 *   POST /v1/session/logout    — clear cookies + revoke refresh tokens (logout).
 *
 * Two cookies are set on login, both Domain=.appointmentturn.com:
 *   at_session  — the ID token. HttpOnly (JS cannot read it). Used for API auth.
 *   at_auth=1   — a readable flag (NOT HttpOnly). Carries no token; lets the
 *                 marketing site show Log out vs Log in. Same 60-min expiry.
 * Logout clears BOTH (and the SPA's at_pkce cookie).
 *
 * Launch hardening:
 *   • PKCE is mandatory on the exchange (session.mjs buildTokenForm) — the
 *     hosted-UI client is public, so without it an intercepted code was a login.
 *   • Logout VERIFIES the session JWT (RS256 against the broker pool JWKS,
 *     auth.mjs — byte copy of the authorizer core) before calling
 *     AdminUserGlobalSignOut. Previously the username was taken from an
 *     unverified payload, so anyone could forge a cookie and sign out any
 *     broker whose email they knew.
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { CognitoIdentityProviderClient, AdminUserGlobalSignOutCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyJwt, decodeJwt } from "./auth.mjs";
import {
  buildTokenForm, readSessionCookie,
  sessionCookie, authFlagCookie, clearSession, clearAuthFlag, clearPkce,
} from "./session.mjs";

const sm      = new SecretsManagerClient({});
const cognito = new CognitoIdentityProviderClient({});

// Env-aware. prod injects neither var (lambda.tf) → fallbacks resolve to the
// original prod literals (zero-diff); dev injects auth.dev / app.dev hosts so the
// hosted-UI code exchange targets the correct environment.
const TOKEN_ENDPOINT  = `${process.env.AUTH_BASE_URL ?? "https://auth.appointmentturn.com"}/oauth2/token`;
const REDIRECT_URI    = process.env.DASHBOARD_URL ?? "https://app.appointmentturn.com/dashboard";

let _cfg = null, _exp = 0;
async function getCognitoConfig() {
  if (Date.now() < _exp && _cfg) return _cfg;
  const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_COGNITO }));
  _cfg = JSON.parse(r.SecretString);
  _exp = Date.now() + 300_000;
  return _cfg;
}

// JWKS for the broker pool — same cache/rotation strategy as the authorizer.
const jwksCache = {};   // issuer → { jwks, exp }
async function getJwks(issuer, force = false) {
  const cached = jwksCache[issuer];
  if (!force && cached && Date.now() < cached.exp) return cached.jwks;
  const r = await fetch(`${issuer}/.well-known/jwks.json`);
  if (!r.ok) throw new Error(`jwks ${r.status}`);
  const jwks = await r.json();
  jwksCache[issuer] = { jwks, exp: Date.now() + 3_600_000 };
  return jwks;
}

async function verifySessionToken(token, cfg) {
  const issuer = cfg.broker_issuer, audience = cfg.broker_client_id;
  if (!issuer || !audience) return null;
  let jwks = await getJwks(issuer);
  let payload = verifyJwt(token, jwks, { issuer, audience });
  if (!payload) {
    const kid = decodeJwt(token)?.header?.kid;
    if (kid && !(jwks.keys ?? []).some(k => k.kid === kid)) {   // key rotation → one forced refetch
      jwks = await getJwks(issuer, true);
      payload = verifyJwt(token, jwks, { issuer, audience });
    }
  }
  return payload;
}

function json(status, body, cookies) {
  const out = { statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  if (cookies) out.cookies = cookies;
  return out;
}

// ── LOGOUT ────────────────────────────────────────────────────────────────────
async function logoutHandler(event) {
  const token = readSessionCookie(event.headers);
  if (token) {
    try {
      const cfg     = await getCognitoConfig();
      const payload = await verifySessionToken(token, cfg);
      const username = payload?.["cognito:username"] || payload?.username;
      if (!payload) {
        console.warn(JSON.stringify({ level: "WARN", event: "GLOBAL_SIGNOUT_UNVERIFIED_TOKEN", ts: Date.now() }));
      } else if (username) {
        const poolId = cfg.broker_pool_id || (cfg.broker_issuer ? cfg.broker_issuer.split("/").pop() : null);
        if (poolId) {
          await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: poolId, Username: username }));
          console.log(JSON.stringify({ level: "INFO", event: "GLOBAL_SIGNOUT", ts: Date.now() }));
        }
      }
    } catch (err) {
      console.warn(JSON.stringify({ level: "WARN", event: "GLOBAL_SIGNOUT_FAILED", error: err.message, ts: Date.now() }));
    }
  }
  return json(200, { ok: true }, [clearSession, clearAuthFlag, clearPkce]);
}

// ── EXCHANGE ──────────────────────────────────────────────────────────────────
async function exchangeHandler(event) {
  const { code, code_verifier } = JSON.parse(event.body ?? "{}");
  if (!code) return json(400, { error: "missing code" });

  const cfg = await getCognitoConfig();
  if (!cfg.broker_client_id) return json(500, { error: "client not configured" });

  let form;
  try {
    form = buildTokenForm({ clientId: cfg.broker_client_id, code, codeVerifier: code_verifier, redirectUri: REDIRECT_URI });
  } catch {
    console.warn(JSON.stringify({ level: "WARN", event: "PKCE_VERIFIER_MISSING", ts: Date.now() }));
    return json(400, { error: "pkce_required" });
  }

  const res = await fetch(TOKEN_ENDPOINT, {
    method:  "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body:    form.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(JSON.stringify({ level: "ERROR", event: "TOKEN_EXCHANGE_FAILED", status: res.status, body: text, ts: Date.now() }));
    return json(400, { error: "exchange_failed" }, [clearPkce]);
  }

  const tokens = await res.json();
  if (!tokens.id_token) return json(400, { error: "no_id_token" }, [clearPkce]);

  console.log(JSON.stringify({ level: "INFO", event: "SESSION_ESTABLISHED", ts: Date.now() }));
  return json(200, { ok: true }, [sessionCookie(tokens.id_token), authFlagCookie, clearPkce]);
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
