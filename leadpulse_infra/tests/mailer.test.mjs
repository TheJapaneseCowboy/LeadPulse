import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildMailPayload, MAIL_FROM, MAIL_REPLY_TO, RESEND_URL } from "../lambda_src/ai/mailer.mjs";

// Resend mailer (SES prod access denied) — payload shape + the policy
// constants every provider swap must preserve.

test("payload: to/subject/text/html/from/reply_to in Resend shape", () => {
  const p = buildMailPayload({ to: "a@b.co", subject: "Hi", text: "t", html: "<p>h</p>" });
  assert.deepEqual(p, { from: MAIL_FROM, to: ["a@b.co"], subject: "Hi", reply_to: MAIL_REPLY_TO, text: "t", html: "<p>h</p>" });
});

test("html-only and text-only payloads omit the absent body field", () => {
  assert.equal("text" in buildMailPayload({ to: "a@b.co", subject: "s", html: "<p>x</p>" }), false);
  assert.equal("html" in buildMailPayload({ to: "a@b.co", subject: "s", text: "x" }), false);
});

test("missing essentials throw (never silently send empty mail)", () => {
  assert.throws(() => buildMailPayload({ subject: "s", text: "x" }));
  assert.throws(() => buildMailPayload({ to: "a@b.co", text: "x" }));
  assert.throws(() => buildMailPayload({ to: "a@b.co", subject: "s" }));
});

test("from override supported; defaults are policy-compliant (never no-reply@)", () => {
  const p = buildMailPayload({ to: "a@b.co", subject: "s", text: "x", from: "AppointmentTurn <support@appointmentturn.com>" });
  assert.match(p.from, /support@appointmentturn\.com/);
  assert.doesNotMatch(MAIL_FROM, /no-reply/);
  assert.equal(MAIL_REPLY_TO, "support@appointmentturn.com");
  assert.equal(RESEND_URL, "https://api.resend.com/emails");
});

// ── Drift guards: three byte-identical copies (per-directory lambda zips) ────
test("ai / fub_oauth_init / fub_api_setup / stripe_webhook / dashboard mailer copies are identical", () => {
  const read = (d) => readFileSync(new URL(`../lambda_src/${d}/mailer.mjs`, import.meta.url), "utf8");
  const canonical = read("ai");
  for (const d of ["fub_oauth_init", "fub_api_setup", "stripe_webhook", "dashboard"]) assert.equal(read(d), canonical, `${d} drifted`);
});
