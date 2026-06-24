import { test } from "node:test";
import assert from "node:assert/strict";
import { isOptOut, isOptIn } from "../lambda_src/ingest/optout.mjs";

test("isOptOut: recognizes stop-family keywords", () => {
  for (const w of ["STOP", "stop", "Stop.", "UNSUBSCRIBE", "cancel", "END", "quit", "stopall"]) {
    assert.equal(isOptOut(w), true, w);
  }
});
test("isOptOut: matches a leading keyword, ignores mid-sentence", () => {
  assert.equal(isOptOut("stop texting me"), true);   // first word
  assert.equal(isOptOut("please stop"), false);      // not first word
  assert.equal(isOptOut("I want a stop sign"), false);
  assert.equal(isOptOut("yes"), false);
  assert.equal(isOptOut(""), false);
  assert.equal(isOptOut(undefined), false);
});

test("isOptIn: recognizes start-family keywords", () => {
  assert.equal(isOptIn("START"), true);
  assert.equal(isOptIn("unstop"), true);
  assert.equal(isOptIn("yes"), true);
});
test("isOptIn: not triggered by normal words", () => {
  assert.equal(isOptIn("stop"), false);
  assert.equal(isOptIn("starting next week"), false); // "starting" ≠ "start"
  assert.equal(isOptIn("no thanks"), false);
});
