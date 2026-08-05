import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// KAN-72: contract test between the dashboard's Google Calendar connect UI and
// the cal_google_oauth backend. Neither side may drift silently: the UI must
// call the real route and honor the callback's exact redirect params, and the
// backend must keep producing them.

const html = readFileSync(new URL("../../code/dashboard/index.html", import.meta.url), "utf8");
const backend = readFileSync(new URL("../lambda_src/calendar/oauth/index.mjs", import.meta.url), "utf8");
const gmod = readFileSync(new URL("../lambda_src/calendar/oauth/google.mjs", import.meta.url), "utf8");

// ── UI side ───────────────────────────────────────────────────────────────────
test("dashboard has a live Google Calendar connect card (Cal.com placeholder gone)", () => {
  assert.ok(html.includes('id="gcal-action"'), "connect button missing");
  assert.ok(html.includes('id="gcal-chip"'), "status chip missing");
  assert.equal(html.includes("Cal.com"), false, "dead Cal.com placeholder still present");
});
test("UI calls the authenticated start route with credentials", () => {
  assert.ok(html.includes("/v1/calendar/google/oauth/start"));
  const snippet = html.slice(html.indexOf("/v1/calendar/google/oauth/start") - 300,
                             html.indexOf("/v1/calendar/google/oauth/start") + 300);
  assert.match(snippet, /credentials:\s*'include'/, "session cookie not sent");
  assert.match(snippet, /method:\s*'POST'/, "start must be POST");
});
test("UI consumes the start response's authorize_url field", () => {
  assert.ok(html.includes("authorize_url"));
});
test("UI handles both callback redirect params", () => {
  assert.ok(html.includes("gcal_connected"), "success param unhandled");
  assert.ok(html.includes("gcal_error"), "error param unhandled");
});

// ── Backend side (params the UI depends on must keep existing) ────────────────
test("backend start returns authorize_url (the field the UI reads)", () => {
  assert.match(backend, /authorize_url/);
});
test("backend callback redirects with the exact params the UI parses", () => {
  assert.match(backend, /gcal_connected=1/);
  assert.match(backend, /gcal_error=/);
});
test("backend route matches the path the UI calls", () => {
  // Route is registered in apigateway.tf; the handler dispatches on the path.
  assert.match(backend, /calendar\/google\/oauth/);
  assert.match(gmod, /accounts\.google\.com|googleapis\.com/, "authorize URL builder must target Google");
});
