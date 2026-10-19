import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { PLAN_MAX_AGENTS } from "../lambda_src/stripe_webhook/verify.mjs";

// One commercial path (2026-10, Karoly): the public site sells exactly ONE
// thing — the supervised Team pilot for Follow Up Boss teams of 3–10 agents at
// $497/month, month-to-month. Since 2026-10-12 the pilot is self-serve: the
// Team CTA is a data-plan="team" Stripe checkout button and the old "Request a
// pilot" mailto is gone. Since 2026-10-19 every plan carries a 7-day free trial
// that starts at texting-registration approval (card on file, nothing charged
// at checkout; tests/billing_trial.test.mjs). Everything below is a
// static assertion over the
// shipped files so no single edit can silently re-introduce the old $697 /
// free-trial / "under 60 seconds" / "24/7" copy or an unbuilt feature claim.

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const index    = read("../../code/website/index.html");
const teamPage = read("../../code/website/subpages/team.html");
const checkout = read("../../code/website/script/checkout.js");
const lambda   = read("../lambda_src/checkout/index.mjs");
const onboard  = fileURLToPath(new URL("../../scripts/onboard_tenant.sh", import.meta.url));

// Strip HTML comments so a commented-out button never counts as present.
const live = (html) => html.replace(/<!--[\s\S]*?-->/g, "");
const ldJson = (html) => [...html.matchAll(/<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/g)].map((m) => m[1]);

// The retired pilot-request mailto (subject "AppointmentTurn pilot request"); must stay absent.
const mailtoHrefs = (html) => [...live(html).matchAll(/href="(mailto:support@appointmentturn\.com\?[^"]*)"/g)].map((m) => m[1]);

// ── Team pilot copy ─────────────────────────────────────────────────────────
test("index.html and team.html carry none of the retired claims", () => {
  for (const [name, html] of [["index.html", index], ["team.html", teamPage]]) {
    assert.doesNotMatch(html, /697/, `${name}: old $697 Team price`);
    assert.doesNotMatch(html, /60 seconds/i, `${name}: "under 60 seconds" claim`);
    assert.doesNotMatch(html, /\b60s\b/, `${name}: "60s" claim`);
    assert.doesNotMatch(html, /24\/7/, `${name}: "24/7" claim (quiet hours apply)`);
    assert.doesNotMatch(html, /all major crms/i, `${name}: "All major CRMs" claim`);
    assert.doesNotMatch(html, /SMS \+ Email \+ Voice/i, `${name}: email/voice channel claim`);
  }
  // Since 2026-10-19 every plan carries the provisional trial; the old 'charged today' Team copy must be gone.
  assert.doesNotMatch(teamPage, /charged today|no free trial/i, "team.html must not carry the pre-2026-10-19 'charged today' copy");
  assert.match(teamPage, /7-day free trial from texting approval/i, "team.html states when the trial starts");
  const pricing = live(index.slice(index.indexOf('id="pricing"')));
  assert.doesNotMatch(pricing.slice(pricing.indexOf('<div class="tier">Team</div>') - 200, pricing.indexOf('<div class="tier">Team</div>') + 1400), /charged today|no free trial/i, "index Team card must not carry the 'charged today' copy");
});

test("team.html makes no unbuilt feature claims", () => {
  for (const claim of [/listing[- ]agent/i, /calendar-aware/i, /leaderboard/i, /leads\/mo/i, /leads per month/i, /white-label/i, /voice channel/i, /, email, and voice/i, /unlimited leads/i, /sierra|kvcore/i]) {
    assert.doesNotMatch(live(teamPage), claim, `team.html still claims ${claim}`);
  }
  assert.match(teamPage, /Performance-based (round-robin )?routing/, "performance-based routing (built) should stay");
});

test("index pricing card shows the $497 Team plan for FUB teams of 3–10, month-to-month, trial from texting approval", () => {
  const pricing = live(index.slice(index.indexOf('id="pricing"')));
  const card = pricing.slice(pricing.indexOf('class="price-card feat'), pricing.indexOf('id="team-cta"'));
  assert.match(card, /<div class="tier">Team<\/div>/, "Team tier missing");
  assert.match(card, /\$497<span>\/mo<\/span>/, "Team price not $497/mo");
  assert.match(card, /Follow Up Boss teams of 3[–-]10 agents/, "Team audience not FUB teams of 3–10");
  assert.match(card, /Month-to-month, cancel any time/, "month-to-month wording missing");
  assert.match(card, /7-day free trial from texting approval/i, "the Team card must say when the trial starts");
  assert.match(card, /<li>SMS conversations<\/li>/, "SMS conversations bullet missing");
  assert.match(card, /<li>Follow Up Boss<\/li>/, "Follow Up Boss bullet missing");
  assert.doesNotMatch(card, /leads\/mo|Everything in Solo/, "lead cap / inherited-plan wording on Team card");
  assert.match(pricing, /id="solo-cta"/, "solo CTA regressed");
  assert.match(pricing, /\$149<span>\/mo<\/span>/, "Solo price changed");
});

test("team.html meta, og, hero, price row and facts all say $497 month-to-month Team plan with the trial from approval", () => {
  const meta = teamPage.match(/<meta name="description" content="([^"]*)"/)[1];
  assert.match(meta, /\$497\/month/); assert.match(meta, /month-to-month/i); assert.match(meta, /cancel any time/i); assert.match(meta, /3 to 10 agents/);
  const og = teamPage.match(/<meta property="og:description" content="([^"]*)"/)[1];
  assert.match(og, /\$497\/month/); assert.match(og, /month-to-month/i);
  assert.match(teamPage, /<meta property="og:title" content="AppointmentTurn — Team Plan"/);
  assert.doesNotMatch(teamPage, /pilot|supervised/i, "team.html must carry no pilot / supervised framing");
  assert.match(teamPage, /<span class="eyebrow">Team plan/, "hero eyebrow not Team plan");
  assert.match(teamPage, /<span class="amt">\$497<\/span><span class="per">\/month<\/span><span class="tag">7-day free trial from texting approval · Card on file · Cancel any time<\/span>/, "price row");
  assert.match(teamPage, /<span class="fact"><b>3[–-]10<\/b> agents<\/span>/, "facts: 3–10 agents");
  assert.match(teamPage, /<span class="fact">SMS conversations<\/span>/);
  assert.match(teamPage, /<span class="fact">Follow Up Boss<\/span>/);
});

test("JSON-LD on both pages parses and prices the Team plan at 497 (Solo unchanged at 149)", () => {
  const indexBlocks = ldJson(index).map((s) => JSON.parse(s));
  const app = indexBlocks.find((b) => b["@type"] === "SoftwareApplication");
  assert.ok(app, "SoftwareApplication JSON-LD missing on index");
  assert.doesNotMatch(app.description, /60 seconds|24\/7/);
  const solo = app.offers.find((o) => o.name === "Solo");
  const team = app.offers.find((o) => /^Team/.test(o.name));
  assert.equal(solo.price, "149");
  assert.equal(team.price, "497");
  assert.equal(team.name, "Team", "index Team offer is the plan, not a pilot");
  assert.equal(team.priceCurrency, "USD");

  const [product] = ldJson(teamPage).map((s) => JSON.parse(s));
  assert.equal(product["@type"], "Product");
  assert.match(product.name, /Team plan/); assert.doesNotMatch(product.description, /supervised|pilot/i);
  assert.equal(product.offers.price, "497");
  assert.equal(product.offers.priceCurrency, "USD");
});

// ── Team CTA: self-serve checkout (2026-10-12) ──────────────────────────────
// The pilot is bought on the site: the Team CTA is a data-plan="team" Stripe
// checkout button (details + consent contract in tests/pilot_self_serve.test.mjs).
// This test keeps the old inquiry path from creeping back.
test("Team CTA is the plan=team checkout button; the pilot-request mailto and inquiry forms are gone", () => {
  const pricing = live(index.slice(index.indexOf('id="pricing"')));
  assert.match(pricing, /<button class="btn btn-primary" id="team-cta" data-plan="team">/, "index #team-cta must be the checkout button");
  assert.equal(mailtoHrefs(index).length, 0, "index still carries the pilot-request mailto");
  assert.equal(mailtoHrefs(teamPage).length, 0, "team.html still carries the pilot-request mailto");
  assert.doesNotMatch(live(teamPage), /Request a pilot/, "old inquiry CTA wording");
  assert.doesNotMatch(live(teamPage), /Start free trial|Start your 7-day/, "team.html must not sell a trial (the pilot is paid from day one)");
  // No backend routes or forms were added for an inquiry; checkout is the only path.
  assert.doesNotMatch(live(teamPage), /\/v1\/pilot|pilotForm|id="pilot/);
});

test("checkout.js paused state hides the Solo plan link and disables every [data-plan] button, Team included", () => {
  assert.ok(checkout.includes('"/v1/checkout/session"'));
  assert.match(checkout, /payload = \{ plan: plan \}/);
  assert.match(checkout, /\["solo-cta"\]\.forEach/, "paused id list must be exactly the Solo plan link (it has no data-plan)");
  assert.ok(!checkout.includes('"team-cta"'), "no special-casing of #team-cta: it is a [data-plan] button like Solo's");
  assert.match(checkout, /querySelectorAll\("\[data-plan\]"\)\.forEach\(function \(b\) \{\s*b\.disabled = true;/);
  const liveIndex = live(index);
  assert.match(liveIndex.slice(liveIndex.indexOf('id="team-cta"') - 200, liveIndex.indexOf('id="team-cta"') + 400), /data-plan="team"/, "index Team CTA must carry data-plan so the paused branch reaches it");
});

test("checkout lambda and stripe_webhook both know the team plan (10 seats)", () => {
  assert.match(lambda, /team:\s*"PRICE_TEAM"/, "checkout has no price key for team");
  assert.match(lambda, /team:\s*10,/, "checkout PLAN_MAX_AGENTS.team != 10");
  assert.equal(PLAN_MAX_AGENTS.team, 10);
});

// ── onboard_tenant.sh: environment is a required argument ───────────────────
test("onboard_tenant.sh parses (bash -n) and derives PREFIX from the env argument", () => {
  const syntax = spawnSync("bash", ["-n", onboard], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const src = readFileSync(onboard, "utf8");
  assert.match(src, /^PREFIX="leadpulse-\$\{ENV\}"/m, "PREFIX must be derived from ENV");
  assert.doesNotMatch(src, /^PREFIX="leadpulse-dev"/m, "PREFIX is still hardcoded to dev");
  assert.match(src, /^# Usage: \.\/onboard_tenant\.sh <dev\|prod>/m, "usage comment not updated");
  // Validation must sit before the first aws command in the source (the header
  // comment mentions the aws CLI, so match command positions, not the word).
  const firstAwsCall = Math.min(...[/^[A-Z_]+=\$\(aws /m, /^aws /m].map((re) => src.search(re)).filter((i) => i >= 0));
  assert.ok(firstAwsCall > 0 && src.indexOf("case \"$ENV\" in") < firstAwsCall, "env validation must precede any aws call");
});

test("onboard_tenant.sh rejects a missing or invalid env before calling aws", () => {
  // A fake `aws` on PATH records any invocation; the script must exit first.
  const dir = mkdtempSync(join(tmpdir(), "onboard-"));
  const marker = join(dir, "aws-called");
  const fake = join(dir, "aws");
  writeFileSync(fake, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(fake, 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  for (const args of [[], ["staging"], ["DEV"], ["prod extra"]]) {
    const r = spawnSync("bash", [onboard, ...args], { encoding: "utf8", env, input: "" });
    assert.notEqual(r.status, 0, `args ${JSON.stringify(args)} should fail`);
    assert.match(r.stderr, /Usage: .*onboard_tenant\.sh <dev\|prod>/, `usage text for ${JSON.stringify(args)}`);
    assert.doesNotMatch(r.stdout, /Looking up AWS resources/, "must exit before resource lookup");
    assert.ok(!existsSync(marker), `aws was invoked for args ${JSON.stringify(args)}`);
  }
});
