import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  verifyJwt, decodeJwt, extractToken, authResponse, isAuthorized,
} from "../lambda_src/authorizer/auth.mjs";

// KAN-66: the auth boundary — RS256 JWT verification (allow / expired / tampered),
// alg-downgrade rejection, and tenant/role claim extraction + route enforcement.

// ── Test key material: real RSA keypair, JWKS-shaped like Cognito's ──────────
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const { publicKey: strangerPub, privateKey: strangerPriv } =
  crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

const jwk = (key, kid) => ({ ...key.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" });
const JWKS = { keys: [jwk(publicKey, "kid-1")] };

const ISSUER   = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TESTPOOL";
const AUDIENCE = "test-client-id";
const NOW      = 1_750_000_000; // fixed clock (seconds)

const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

function signJwt(payload, { alg = "RS256", kid = "kid-1", key = privateKey } = {}) {
  const input = `${b64u({ alg, typ: "JWT", kid })}.${b64u(payload)}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input), key).toString("base64url");
  return `${input}.${sig}`;
}

const claims = (over = {}) => ({
  iss: ISSUER, aud: AUDIENCE, sub: "user-1", exp: NOW + 3600,
  tenant_id: "t1", role: "broker", email: "b@x.com", ...over,
});

const verify = (token) => verifyJwt(token, JWKS, { issuer: ISSUER, audience: AUDIENCE, nowS: NOW });

// ── verifyJwt: allow / deny ───────────────────────────────────────────────────
test("valid JWT → payload returned (allow path)", () => {
  const p = verify(signJwt(claims()));
  assert.equal(p.tenant_id, "t1");
  assert.equal(p.sub, "user-1");
});
test("expired JWT → deny", () => {
  assert.equal(verify(signJwt(claims({ exp: NOW - 1 }))), null);
  assert.equal(verify(signJwt(claims({ exp: NOW }))), null); // boundary: exp == now
});
test("missing exp → deny (exp is required)", () => {
  const c = claims(); delete c.exp;
  assert.equal(verify(signJwt(c)), null);
});
test("tampered payload → deny (claim swapped after signing)", () => {
  const token = signJwt(claims({ role: "agent" }));
  const [h, , s] = token.split(".");
  const forged = b64u(claims({ role: "broker" })); // privilege escalation attempt
  assert.equal(verify(`${h}.${forged}.${s}`), null);
});
test("token signed by a foreign key → deny", () => {
  assert.equal(verify(signJwt(claims(), { key: strangerPriv })), null);
});
test("alg downgrade attempts → deny (none / HS256 pinned out)", () => {
  const input = `${b64u({ alg: "none", typ: "JWT" })}.${b64u(claims())}`;
  assert.equal(verify(`${input}.`), null);
  const hsInput = `${b64u({ alg: "HS256", typ: "JWT", kid: "kid-1" })}.${b64u(claims())}`;
  const hsSig = crypto.createHmac("sha256", "guessed").update(hsInput).digest("base64url");
  assert.equal(verify(`${hsInput}.${hsSig}`), null);
});
test("wrong issuer or audience → deny", () => {
  assert.equal(verify(signJwt(claims({ iss: "https://evil.example.com" }))), null);
  assert.equal(verify(signJwt(claims({ aud: "other-client" }))), null);
});
test("aud array containing the client id → allow (Cognito can send arrays)", () => {
  assert.ok(verify(signJwt(claims({ aud: ["x", AUDIENCE] }))));
});
test("nbf in the future → deny; nbf in the past → allow", () => {
  assert.equal(verify(signJwt(claims({ nbf: NOW + 60 }))), null);
  assert.ok(verify(signJwt(claims({ nbf: NOW - 60 }))));
});
test("unknown kid → deny (no key candidates)", () => {
  assert.equal(verify(signJwt(claims(), { kid: "kid-rotated-away" })), null);
});
test("kid selection picks the right key from a multi-key JWKS", () => {
  const multi = { keys: [jwk(strangerPub, "kid-other"), jwk(publicKey, "kid-1")] };
  assert.ok(verifyJwt(signJwt(claims()), multi, { issuer: ISSUER, audience: AUDIENCE, nowS: NOW }));
});
test("malformed tokens → deny, never throw", () => {
  for (const bad of ["", "a.b", "a.b.c.d", "not-a-jwt", null, undefined, "..."])
    assert.equal(verify(bad), null);
});
test("empty / missing JWKS → deny", () => {
  const token = signJwt(claims());
  assert.equal(verifyJwt(token, { keys: [] }, { issuer: ISSUER, audience: AUDIENCE, nowS: NOW }), null);
  assert.equal(verifyJwt(token, null, { issuer: ISSUER, audience: AUDIENCE, nowS: NOW }), null);
});
test("decodeJwt exposes the kid for the JWKS rotation refresh", () => {
  assert.equal(decodeJwt(signJwt(claims()))?.header.kid, "kid-1");
});

// ── extractToken: Authorization header OR at_session cookie ─────────────────
test("extractToken: Bearer header (both casings), Bearer prefix stripped", () => {
  assert.equal(extractToken({ headers: { authorization: "Bearer tok1" } }), "tok1");
  assert.equal(extractToken({ headers: { Authorization: "bearer tok2" } }), "tok2");
});
test("extractToken: at_session cookie, URL-decoded, among other cookies", () => {
  assert.equal(extractToken({ headers: { cookie: "a=1; at_session=tok%2Bx; b=2" } }), "tok+x");
  assert.equal(extractToken({ headers: { Cookie: "at_session=tok3" } }), "tok3");
});
test("extractToken: header wins over cookie; nothing → empty string", () => {
  assert.equal(extractToken({ headers: { authorization: "Bearer h", cookie: "at_session=c" } }), "h");
  assert.equal(extractToken({ headers: {} }), "");
  assert.equal(extractToken({}), "");
});

// ── Role/route enforcement + claim extraction ────────────────────────────────
test("broker-only routes deny agents; agent-only routes deny brokers", () => {
  assert.equal(isAuthorized("agent",  "GET /v1/billing"), false);
  assert.equal(isAuthorized("broker", "GET /v1/billing"), true);
  // KAN-19: claim is shared at the authorizer; the dashboard handler enforces
  // the finer rule (agents claim their tokens, brokers only SOLO_BROKER tokens).
  assert.equal(isAuthorized("broker", "POST /v1/leads/claim"), true);
  assert.equal(isAuthorized("agent",  "POST /v1/leads/claim"), true);
  assert.equal(isAuthorized("agent",  "GET /v1/leads"), true);   // shared route
  assert.equal(isAuthorized("broker", "GET /v1/leads"), true);
});
test("authResponse: allow with full context from tenant_id/role claims", () => {
  const r = authResponse(claims(), "GET /v1/billing");
  assert.deepEqual(r, {
    isAuthorized: true,
    context: { team_id: "t1", role: "broker", sub: "user-1", email: "b@x.com" },
  });
});
test("authResponse: falls back to Cognito custom:* claims; role defaults to agent", () => {
  const p = { sub: "u2", "custom:team_id": "t9" }; // no role claim
  const r = authResponse(p, "GET /v1/leads/mine");
  assert.equal(r.isAuthorized, true);
  assert.equal(r.context.team_id, "t9");
  assert.equal(r.context.role, "agent");
  assert.equal(r.context.email, "");
});
test("authResponse: missing tenant claim → deny (Law 8: no tenant, no access)", () => {
  assert.deepEqual(authResponse({ sub: "u", role: "broker" }, "GET /v1/leads"), { isAuthorized: false });
});
test("authResponse: verified but wrong role for the route → deny", () => {
  assert.deepEqual(authResponse(claims({ role: "agent" }), "GET /v1/billing"), { isAuthorized: false });
});
