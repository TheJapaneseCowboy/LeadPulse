// code/website/subpages/legal.html — the legal page must describe what the code
// does. Three statements were corrected on 2026-10-11 (lifecycle corrections):
// no self-sent STOP confirmation, no "opt-in before the conversation" claim, and
// every opt-out keyword the page lists must be honoured by ingest/optout.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isOptOut } from "../lambda_src/ingest/optout.mjs";
import { QUIET_START_HOUR } from "../lambda_src/ai/comms.mjs";

const html = readFileSync(new URL("../../code/website/subpages/legal.html", import.meta.url), "utf8");
const text = html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const consentSection = html.slice(html.indexOf('id="lead-consent"'));

test("legal page: opt-out row does not promise a confirmation from us", () => {
  assert.ok(text.includes("Reply STOP at any time to cancel; no further messages will be sent unless you opt in again."));
  assert.equal(text.includes("you'll get a confirmation"), false, "we send no confirmation; the carrier-side STOP reply is Twilio's");
});

test("legal page: initial response section describes the real flow (first text answers the inquiry; replies continue only while the lead replies)", () => {
  assert.equal(text.includes("will not proceed with an automated conversation unless the lead affirmatively replies and opts in"), false);
  assert.equal(text.includes("asks the lead to confirm that they wish to continue"), false);
  assert.ok(text.includes("includes opt-out instructions (reply STOP) and a message-and-data-rates notice"));
  assert.ok(text.includes("Automated conversational replies continue only while the lead keeps replying; each automated reply is sent in response to a message from the lead."));
  assert.ok(text.includes("If the lead replies with an opt-out keyword, the Service is configured to halt all automated messaging."));
});

test("legal page: every listed opt-out keyword is honoured by isOptOut (incl. REVOKE and hyphenated OPT-OUT)", () => {
  const m = text.match(/including by replying ([A-Z, \-]+?) or REVOKE\./);
  assert.ok(m, "keyword sentence present with REVOKE last");
  const listed = [...m[1].split(/,\s*/).map((s) => s.trim()).filter(Boolean), "REVOKE"];
  assert.deepEqual(listed, ["STOP", "QUIT", "END", "CANCEL", "UNSUBSCRIBE", "OPT-OUT", "REVOKE"]);
  for (const kw of listed) {
    assert.equal(isOptOut(kw), true, kw);
    assert.equal(isOptOut(kw.toLowerCase()), true, kw.toLowerCase());
    assert.equal(isOptOut(`${kw}.`), true, `${kw}.`);
    assert.equal(isOptOut(`${kw} please`), true, `${kw} please`);   // first word
    assert.equal(isOptOut(`please ${kw}`), false, `please ${kw}`);  // not first word (current semantics)
  }
});

test("legal page: consent section dated 2026-10-11, terms section dated 2026-10-19 (trial and billing), the other two unchanged", () => {
  assert.ok(consentSection.includes('<div class="updated">Last updated: October 11, 2026</div>'));
  assert.equal(html.includes("June 21, 2026"), false, "old consent-section date gone");
  const terms = html.slice(html.indexOf('id="tos"'), html.indexOf('id="privacy"'));
  assert.ok(terms.includes('<div class="updated">Last updated: October 19, 2026 (section 3: trial and billing terms)</div>'), "terms section carries the billing-terms date");
  assert.equal((html.match(/Last updated: June 9, 2026/g) ?? []).length, 2, "privacy and the third section keep their date");
});

test("legal page: terms section 3 states the trial, the 20-day cap, the reminders and cancellation in the user's words", () => {
  const terms = text.slice(text.indexOf("1. Agreement to terms"), text.indexOf("Privacy Policy", text.indexOf("1. Agreement to terms")));
  assert.ok(/card on file/i.test(terms), "card on file at checkout");
  assert.ok(/7-day free trial/i.test(terms) && /carriers approve your business texting registration/i.test(terms), "7-day trial starts at registration approval");
  assert.ok(/20 days/.test(terms), "20-day cap when no registration is submitted");
  assert.ok(/every 30 days|monthly|every month/i.test(terms), "monthly cadence");
  assert.ok(/7 days before/i.test(terms), "reminder before the first charge");
  assert.ok(/cancel/i.test(terms), "cancellation");
});

test("legal page: quiet-hours tooling exists in code at the 8pm cutoff the page relies on", () => {
  assert.ok(text.includes("quiet-hours controls"));
  assert.equal(QUIET_START_HOUR, 20);
});
