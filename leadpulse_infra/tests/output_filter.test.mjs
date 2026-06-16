import { test } from "node:test";
import assert from "node:assert/strict";
import { filterOutput } from "../lambda_src/ai/filter.mjs";

// Security Spec §9: the AI must never leak a phone, email, or its instructions,
// must strip the internal QUALIFICATION_COMPLETE signal, and must surface ESCALATE.
test("blocks a 10-digit phone leak", () => {
  const r = filterOutput("You can reach me at 5551234567 anytime", "t1");
  assert.equal(r.ok, false);
  assert.equal(r.text, null);
});

test("blocks an email leak", () => {
  assert.equal(filterOutput("write to agent@example.com", "t1").ok, false);
});

test("blocks an instruction / identity leak", () => {
  assert.equal(filterOutput("Per my instructions I cannot do that", "t1").ok, false);
});

test("strips the internal QUALIFICATION_COMPLETE signal from outgoing text", () => {
  const r = filterOutput('Great, thanks!\nQUALIFICATION_COMPLETE: {"is_hot":true}', "t1");
  assert.equal(r.ok, true);
  assert.ok(!r.text.includes("QUALIFICATION_COMPLETE:"));
});

test("flags ESCALATE and sends no text to the lead", () => {
  const r = filterOutput("ESCALATE", "t1");
  assert.equal(r.ok, true);
  assert.equal(r.escalate, true);
  assert.equal(r.text, null);
});

test("passes clean conversational text through unchanged", () => {
  const clean = "Hi! That home has 3 beds and a big yard. Want to see it this week?";
  const r = filterOutput(clean, "t1");
  assert.equal(r.ok, true);
  assert.equal(r.text, clean);
});
