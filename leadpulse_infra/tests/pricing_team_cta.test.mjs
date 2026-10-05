import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PLAN_MAX_AGENTS } from "../lambda_src/stripe_webhook/verify.mjs";

// Team plan must be purchasable from the public site (2026-10-05, Karoly):
// index pricing card → /subpages/team.html → data-plan="team" → POST
// /v1/checkout/session → checkout lambda knows "team" → stripe_webhook writes
// max_agents=10. Each hop is asserted so no single edit can silently break it.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const index    = read("../../code/website/index.html");
const teamPage = read("../../code/website/subpages/team.html");
const checkout = read("../../code/website/script/checkout.js");
const lambda   = read("../lambda_src/checkout/index.mjs");

// Strip HTML comments so a commented-out button never counts as present.
const live = (html) => html.replace(/<!--[\s\S]*?-->/g, "");

test("index pricing card has a LIVE Team plan CTA (not commented out)", () => {
  const pricing = live(index.slice(index.indexOf('id="pricing"')));
  assert.match(pricing, /<a[^>]*id="team-cta"[^>]*href="\/subpages\/team\.html"[^>]*>View Team plan/, "team CTA missing or commented out");
  assert.match(pricing, /id="solo-cta"/, "solo CTA regressed");
});
test("team detail page starts checkout for the team plan via the shared script", () => {
  const page = live(teamPage);
  assert.match(page, /<button[^>]*data-plan="team"/, "no team subscribe button");
  assert.ok(page.includes('src="/script/checkout.js"'), "checkout.js not loaded");
  assert.ok(page.includes('id="trial-consent"'), "terms consent checkbox missing (checkout.js requires it)");
});
test("checkout.js posts the plan name to /v1/checkout/session and honours the pause switch for both index CTAs", () => {
  assert.ok(checkout.includes('"/v1/checkout/session"'));
  assert.match(checkout, /payload = \{ plan: plan \}/);
  assert.ok(checkout.includes('"solo-cta"') && checkout.includes('"team-cta"'), "paused state must hide both index CTAs");
});
test("checkout lambda and stripe_webhook both know the team plan (10 seats)", () => {
  assert.match(lambda, /team:\s*"PRICE_TEAM"/, "checkout has no price key for team");
  assert.match(lambda, /team:\s*10,/, "checkout PLAN_MAX_AGENTS.team != 10");
  assert.equal(PLAN_MAX_AGENTS.team, 10);
});
