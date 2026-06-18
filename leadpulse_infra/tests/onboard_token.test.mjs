import { test } from "node:test";
import assert from "node:assert/strict";
import { signToken, verifyToken } from "../lambda_src/onboarding/token.mjs";

const SECRET = "test-onboard-secret";
const future = () => Math.floor(Date.now() / 1000) + 600;
const past   = () => Math.floor(Date.now() / 1000) - 10;

test("round-trip: a token signed here verifies and returns its claims", () => {
  const tok = signToken({ t: "TEAM-1", e: "a@b.com", exp: future() }, SECRET);
  const out = verifyToken(tok, SECRET);
  assert.equal(out.t, "TEAM-1");
  assert.equal(out.e, "a@b.com");
});

test("wrong secret is rejected", () => {
  const tok = signToken({ t: "TEAM-1", exp: future() }, SECRET);
  assert.equal(verifyToken(tok, "other-secret"), null);
});

test("tampered payload is rejected", () => {
  const tok = signToken({ t: "TEAM-1", exp: future() }, SECRET);
  const [h, , s] = tok.split(".");
  const forged = `${h}.${Buffer.from(JSON.stringify({ t: "TEAM-EVIL", exp: future() })).toString("base64url")}.${s}`;
  assert.equal(verifyToken(forged, SECRET), null);
});

test("expired token is rejected", () => {
  const tok = signToken({ t: "TEAM-1", exp: past() }, SECRET);
  assert.equal(verifyToken(tok, SECRET), null);
});

test("token without exp is rejected", () => {
  const tok = signToken({ t: "TEAM-1" }, SECRET);
  assert.equal(verifyToken(tok, SECRET), null);
});

test("malformed tokens are rejected, not thrown", () => {
  assert.equal(verifyToken("", SECRET), null);
  assert.equal(verifyToken("a.b", SECRET), null);
  assert.equal(verifyToken("a.b.c.d", SECRET), null);
  assert.equal(verifyToken(undefined, SECRET), null);
  assert.equal(verifyToken("not-base64.@@@.zzz", SECRET), null);
});
