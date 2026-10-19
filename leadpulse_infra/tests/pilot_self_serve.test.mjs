/**
 * Self-serve Team pilot (2026-10-12, Karoly): a team pays by card, onboards,
 * picks which Follow Up Boss lead sources the AI texts, and submits texting
 * registration — all without an operator. Static contracts over the shipped
 * files plus the pure helpers, in the same style as pricing_team_cta.test.mjs.
 *
 *   1. Checkout: since 2026-10-19 every plan (Team included) is sold with a
 *      card on file and a provisional trial; the real 7-day trial starts at
 *      registration approval (tests/billing_trial.test.mjs). Nothing is
 *      charged at checkout.
 *   2. Site: the Team CTA is a data-plan="team" checkout button on index.html
 *      and team.html (no more mailto), behind the Terms/Privacy consent.
 *   3. Dashboard: GET/PUT /v1/config/fub-intake exist in API Gateway, are
 *      handled by the dashboard Lambda, are broker-only at the authorizer,
 *      and the dashboard page calls them. The helper module the Lambda uses is
 *      a byte-identical copy of the worker's (per-directory zips).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROVISIONAL_TRIAL_DAYS, NO_TRIAL_PLANS, trialDaysFor } from "../lambda_src/checkout/trial.mjs";
import { isAuthorized } from "../lambda_src/authorizer/auth.mjs";
import { intakeAuditEntry } from "../lambda_src/dashboard/intake_rules.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const live = (html) => html.replace(/<!--[\s\S]*?-->/g, "");
const index     = read("../../code/website/index.html");
const teamPage  = read("../../code/website/subpages/team.html");
const checkoutJs = read("../../code/website/script/checkout.js");
const checkoutFn = read("../lambda_src/checkout/index.mjs");
const dashHtml  = read("../../code/dashboard/index.html");
const dashFn    = read("../lambda_src/dashboard/index.mjs");
const tf        = read("../apigateway.tf");

// ── 1. trial policy ───────────────────────────────────────────────────────────
test("every plan, Team included, is sold with the provisional trial; nothing is charged at checkout", () => {
  assert.deepEqual([...NO_TRIAL_PLANS], []);
  for (const plan of ["team", "TEAM", "solo", "brokerage", undefined]) assert.equal(trialDaysFor(plan), PROVISIONAL_TRIAL_DAYS, String(plan));
});
test("checkout lambda sends the provisional trial_period_days through the per-plan helper", () => {
  assert.match(checkoutFn, /import \{ trialDaysFor \} from "\.\/trial\.mjs"/, "checkout must use the per-plan helper");
  assert.doesNotMatch(checkoutFn, /trial_period_days:\s*TRIAL_DAYS/, "the flat constant must not be wired directly");
  assert.match(checkoutFn, /\.\.\.\(trialDaysFor\(plan\) > 0 \? \{ trial_period_days: trialDaysFor\(plan\) \} : \{\}\)/, "trial_period_days must be omitted (not 0) for a plan without a trial — Stripe rejects 0");
});

// ── 2. site CTAs ──────────────────────────────────────────────────────────────
test("index.html Team card is a Stripe checkout button for plan=team (no mailto, $497, trial from texting approval)", () => {
  const card = live(index).slice(live(index).indexOf('<div class="tier">Team</div>') - 200, live(index).indexOf('<div class="tier">Team</div>') + 1400);
  assert.match(card, /<button class="btn btn-primary" id="team-cta" data-plan="team">[^<]*\$497[^<]*<\/button>/, "#team-cta must be a data-plan=team button showing $497");
  assert.doesNotMatch(card, /mailto:/, "the pilot mailto must be gone from the Team card");
  assert.match(card, /7-day free trial from texting approval/i, "the Team card states when the trial starts");
  assert.doesNotMatch(card, /charged today|no free trial/i, "the pre-2026-10-19 'charged today' copy must be gone");
  assert.match(card, /href="\/subpages\/team\.html"/, "Team plan details link should stay");
});
test("team.html hero has the plan=team button behind the Terms/Privacy consent; nav and final CTA jump to it", () => {
  const page = live(teamPage);
  const buttons = [...page.matchAll(/<button class="btn btn-primary" data-plan="team">([^<]*)<\/button>/g)];
  assert.equal(buttons.length, 1, "exactly one checkout button (the hero); other CTAs link to #start");
  assert.match(buttons[0][1], /\$497/);
  assert.doesNotMatch(page, /mailto:support@appointmentturn\.com\?subject=AppointmentTurn%20pilot/, "pilot-request mailto must be gone");
  assert.match(page, /<div class="trial-consent-block" id="start">/, "consent block (checkout.js scrolls to #start)");
  assert.match(page, /<input type="checkbox" id="trial-consent" \/>/, "checkout.js requires #trial-consent when present");
  assert.match(page, /id="trial-msg"/);
  assert.match(page, /legal\.html#terms/); assert.match(page, /legal\.html#privacy/);
  assert.match(page, /\$497\/month with a 7-day free trial that starts when your business texting registration is approved; if no registration is submitted within 20 days, \$497 is charged on day 20\./, "consent copy must state the trial start and the 20-day cap");
  assert.match(page, /lead texting starts automatically after setup and business-texting approval/i, "consent copy must explain that the card unlocks setup, not texting");
  assert.ok((page.match(/href="#start"[^>]*>Start Team plan<\/a>/g) || []).length >= 2, "nav + final CTA link to #start");
  assert.doesNotMatch(page, /charged today|no free trial/i, "the pre-2026-10-19 'charged today' copy must be gone");
  assert.match(page, /<section class="block" id="billing">/, "the How billing works section is on the page");
  assert.doesNotMatch(page, /id="waitlistForm"/, "the waitlist form (contradicts buy-now) lives on index.html only");
  assert.match(page, /no sales call|no onboarding call/i, "the page must say setup is online, no call required");
  assert.match(page, /<script src="\/script\/checkout\.js"><\/script>/, "team.html must load checkout.js for the button to work");
});
test("checkout.js wires every [data-plan] button, posts only the plan name, and disables them while paused", () => {
  assert.match(checkoutJs, /querySelectorAll\("\[data-plan\]"\)\.forEach\(function \(b\) \{\s*b\.addEventListener\("click"/);
  assert.match(checkoutJs, /payload = \{ plan: plan \}/);
  assert.match(checkoutJs, /querySelectorAll\("\[data-plan\]"\)\.forEach\(function \(b\) \{\s*b\.disabled = true;/, "paused state must disable the Team button too");
  assert.doesNotMatch(checkoutJs, /start your trial/i, "consent prompt must be plan-neutral");
});

// ── 3. dashboard intake allowlist ─────────────────────────────────────────────
const INTAKE_ROUTES = ["GET /v1/config/fub-intake", "PUT /v1/config/fub-intake"];
test("fub-intake routes are in apigateway.tf dashboard_routes and handled by the dashboard Lambda", () => {
  for (const r of INTAKE_ROUTES) {
    assert.ok(tf.includes(`"${r}"`), `${r} missing from apigateway.tf dashboard_routes`);
    assert.ok(dashFn.includes(`route === "${r}"`), `${r} not handled in dashboard/index.mjs`);
  }
  assert.match(dashFn, /if \(route === "PUT \/v1\/config\/fub-intake"\) \{\s*if \(role !== "broker"\) return json\(403/, "PUT must check the broker role in-handler too");
  assert.match(dashFn, /intakeRulesUpdateParams\(\{ tableName: process\.env\.TABLE_NAME, teamId, rules: after, audit \}\)/, "must reuse the audited conditional UpdateItem");
  assert.match(dashFn, /tool: "dashboard"/, "audit entries from the dashboard must be labelled");
});
test("fub-intake routes are broker-only at the authorizer (prefix rules)", () => {
  for (const r of INTAKE_ROUTES) {
    assert.equal(isAuthorized("broker", r), true, r);
    assert.equal(isAuthorized("agent", r), false, r);
  }
});
test("dashboard page loads and saves the allowlist with the session cookie, renders with textContent only", () => {
  assert.ok(dashHtml.includes("/v1/config/fub-intake"));
  assert.match(dashHtml, /method: 'PUT', credentials: 'include'[^\n]*fub-intake|fub-intake[^\n]*method: 'PUT'/, "save must PUT with credentials");
  assert.match(dashHtml, /id="intake-sources"/); assert.match(dashHtml, /id="intake-save"/); assert.match(dashHtml, /id="intake-chip"/);
  const intakeJs = dashHtml.slice(dashHtml.indexOf("function renderIntake"), dashHtml.indexOf("function showFubBanner"));
  assert.ok(intakeJs.length > 0, "intake JS block missing");
  assert.doesNotMatch(intakeJs, /innerHTML/, "allowlist values are user data: textContent only");
  assert.match(dashHtml, /loadIntake\(\);/, "must load on dashboard boot");
  assert.match(dashHtml, /no leads are texted/i, "the default-deny state must be spelled out to the broker");
});
test("dashboard/intake_rules.mjs is a byte-identical copy of fub_lead_worker/intake_rules.mjs", () => {
  assert.equal(read("../lambda_src/dashboard/intake_rules.mjs"), read("../lambda_src/fub_lead_worker/intake_rules.mjs"));
});
test("intakeAuditEntry labels the tool (dashboard vs operator script) and defaults to the script", () => {
  const base = { actor: "broker@example.com", environment: "dev", teamId: "TEAM-x", reason: "dashboard", before: { sources: [], tags: [] }, after: { sources: ["zillow"], tags: [] } };
  assert.equal(intakeAuditEntry(base).tool, "set_intake_rules");
  assert.equal(intakeAuditEntry({ ...base, tool: "dashboard" }).tool, "dashboard");
});
