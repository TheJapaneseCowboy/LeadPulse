import { test } from "node:test";
import assert from "node:assert/strict";
import { signToken, verifyToken } from "../lambda_src/routing/jwt.mjs";

// The claim-token integrity the lead loop depends on (routing signs; escalation
// and dashboard verify with the same scheme). Security threat model: a forged or
// replayed claim link must not pass.
const SECRET = "unit-test-signing-secret";
const future = Math.floor(Date.now() / 1000) + 180;

test("round-trips a valid claim token", () => {
  const payload = { lead_id: "LEAD#+15551234567", team_id: "t1", agent_id: "a1", exp: future };
  assert.deepEqual(verifyToken(signToken(payload, SECRET), SECRET), payload);
});

test("rejects a token signed with a different secret", () => {
  const token = signToken({ lead_id: "x", exp: future }, SECRET);
  assert.equal(verifyToken(token, "wrong-secret"), null);
});

test("rejects a tampered payload (agent escalation attempt)", () => {
  const token = signToken({ agent_id: "a1", exp: future }, SECRET);
  const [h, , s] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ agent_id: "attacker", exp: future })).toString("base64url");
  assert.equal(verifyToken(`${h}.${forged}.${s}`, SECRET), null);
});

test("rejects an expired token", () => {
  const token = signToken({ lead_id: "x", exp: Math.floor(Date.now() / 1000) - 1 }, SECRET);
  assert.equal(verifyToken(token, SECRET), null);
});

test("rejects malformed tokens", () => {
  for (const bad of ["not.a.token.x", "only-one-part", "", null, undefined]) {
    assert.equal(verifyToken(bad, SECRET), null);
  }
});

test("expiry is evaluated against the injectable clock", () => {
  const token = signToken({ exp: 1000 }, SECRET);
  assert.ok(verifyToken(token, SECRET, 999));          // valid just before exp
  assert.equal(verifyToken(token, SECRET, 1001), null); // expired just after
});
