// code/dashboard/claim.html — one-tap claim page contract, plus the API Gateway
// route it posts to. The SMS link (routing/handoff.mjs claimUrlFor) lands here
// with ?token=…[&steal=1]; the page's ONLY network call is a POST of the token
// to /v1/leads/claim/token. Nothing claims on page load, and nothing external
// is loaded. Pattern: tests/test_page.test.mjs (static assertions on the file).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { CLAIM_PAGE_PATH } from "../lambda_src/routing/handoff.mjs";
import { CLAIM_TOKEN_ROUTE } from "../lambda_src/dashboard/claim.mjs";

const html   = readFileSync(new URL("../../code/dashboard/claim.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const tf     = readFileSync(new URL("../apigateway.tf", import.meta.url), "utf8");
const deploy = readFileSync(new URL("../../tooling_test_scripts/deploy_frontend.sh", import.meta.url), "utf8");
const hosting = readFileSync(new URL("../app_hosting.tf", import.meta.url), "utf8");

// ── the page ─────────────────────────────────────────────────────────────────
test("claim page: lives where claimUrlFor points (synced under the /dashboard/ prefix)", () => {
  assert.equal(CLAIM_PAGE_PATH, "/dashboard/claim.html");
  assert.ok(existsSync(new URL(`../../code${CLAIM_PAGE_PATH}`, import.meta.url)), "file exists at the linked path");
  assert.ok(/aws s3 sync "\$DASH" "s3:\/\/\$DASH_BUCKET\/dashboard\/"/.test(deploy), "code/dashboard is synced to the /dashboard/ prefix");
  assert.equal(/--exclude "claim\.html"/.test(deploy), false, "claim.html is not excluded from any environment");
});

test("claim page: mobile-first, no indexing, no external scripts or stylesheets", () => {
  assert.ok(/<meta name="viewport" content="width=device-width, initial-scale=1\.0" \/>/.test(html));
  assert.ok(/<meta name="robots" content="noindex, nofollow" \/>/.test(html));
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false, "no external script");
  assert.equal(/<link[^>]*>/i.test(html), false, "no external stylesheet / font");
  assert.equal(/https?:\/\/(?!api(\.dev)?\.appointmentturn\.com")/.test(script), false, "the script only knows the API hosts");
  assert.equal((html.match(/<script>/g) ?? []).length, 1, "exactly one inline script");
});

test("claim page: API host follows the page host (dev → api.dev), same derivation as the dashboard", () => {
  assert.ok(script.includes('"https://api.dev.appointmentturn.com"'), "dev API base present");
  assert.ok(script.includes('"https://api.appointmentturn.com"'), "prod API base present");
  assert.ok(/var IS_DEV\s*=\s*\/\(\^\|\\\.\)dev\\\.appointmentturn\\\.com\$\/i\.test\(location\.hostname\)/.test(script), "IS_DEV gate matches index.html");
  assert.ok(/IS_DEV\s*\?/.test(script), "selection is gated on the page host");
});

test("claim page: the ONLY request is a POST of { token } to the token claim route — never a GET, never on load", () => {
  const fetches = script.match(/fetch\(/g) ?? [];
  assert.equal(fetches.length, 1, "exactly one fetch");
  assert.ok(script.includes(`"${CLAIM_TOKEN_ROUTE.replace("POST ", "")}"`), "posts to /v1/leads/claim/token");
  assert.ok(/method:\s*"POST"/.test(script), "method is POST");
  assert.equal(/method:\s*"GET"/.test(script), false);
  assert.ok(/body:\s*JSON\.stringify\(\{ token: token \}\)/.test(script), "body is { token }");
  assert.ok(/"content-type":\s*"application\/json"/.test(script));
  const clickAt = script.indexOf('addEventListener("click"');
  const fetchAt = script.indexOf("fetch(");
  assert.ok(clickAt > 0 && fetchAt > clickAt, "fetch happens inside the tap handler, not on load");
  assert.equal(/credentials:/.test(script), false, "no cookie needed: the token is the credential");
});

test("claim page: reads token and steal from the query string; token is never put in a URL", () => {
  assert.ok(/new URLSearchParams\(location\.search\)/.test(script));
  assert.ok(/qs\.get\("token"\)/.test(script));
  assert.ok(/qs\.get\("steal"\) === "1"/.test(script));
  assert.equal(/\?token=/.test(script), false, "token never appended to any URL by the page");
  assert.ok(/if \(!token\) \{/.test(script), "missing token is handled");
  assert.ok(/busy/.test(script) && /btn\.disabled = true/.test(script), "double-tap guard");
});

test("claim page: decodes the JWT payload client-side for display only (base64url, no verification)", () => {
  assert.ok(/function decodePayload\(/.test(script));
  assert.ok(/replace\(\/-\/g, "\+"\)\.replace\(\/_\/g, "\/"\)/.test(script), "base64url → base64");
  assert.ok(/atob\(/.test(script));
  assert.equal(/createHmac|crypto\.subtle|verify\(/.test(script), false, "no client-side verification pretence");
  assert.ok(/payload\.exp/.test(script) && /Expires in/.test(script), "shows the expiry countdown");
  assert.ok(/Lead ending in/.test(script), "shows the lead's last digits from lead_id");
});

test("claim page: renders every outcome — success with phone, 409, 400/401/403, other HTTP, network error", () => {
  assert.ok(html.includes("You have this lead. Call them now."), "success copy");
  assert.ok(/data\.lead_phone/.test(script) && /"tel:" \+/.test(script), "tel: link from lead_phone");
  assert.ok(/data\.lead_name/.test(script), "lead name when returned");
  assert.ok(/status === 409/.test(script) && html.includes("Already claimed by someone else"), "409 copy");
  assert.ok(/status === 400 \|\| status === 401 \|\| status === 403/.test(script), "expired / invalid statuses");
  assert.ok(html.includes("Link expired, ask for a new one."), "expired copy");
  assert.ok(/HTTP " \+ status/.test(script), "other statuses are surfaced");
  assert.ok(/\.catch\(function \(\) \{/.test(script) && /Couldn't reach the server/.test(script), "network error copy");
  assert.ok(/data\.claimed === true/.test(script), "success requires the API's claimed flag, not just 2xx");
});

test("claim page: renders with textContent only, buttons are not form submits", () => {
  assert.equal(/innerHTML/.test(html), false, "no innerHTML");
  assert.equal(/document\.write/.test(html), false);
  assert.ok(/<button class="btn" id="claim" type="button">Claim this lead<\/button>/.test(html));
  assert.equal(/<form/.test(html), false, "no form — nothing can GET-submit the token");
});

test("claim page: the inline script parses", () => {
  assert.doesNotThrow(() => new Function("document", "location", "fetch", "URLSearchParams", "atob", "setInterval", script));
});

// ── the route (apigateway.tf) ────────────────────────────────────────────────
function tfBlock(name) {
  const m = tf.match(new RegExp(`resource "aws_apigatewayv2_route" "${name}" \\{([\\s\\S]*?)\\n\\}`));
  return m ? m[1] : null;
}

test("apigateway.tf: POST /v1/leads/claim/token is a public route on the dashboard integration", () => {
  const block = tfBlock("leads_claim_token");
  assert.ok(block, "route resource exists");
  assert.ok(block.includes(`route_key          = "${CLAIM_TOKEN_ROUTE}"`), "route key matches the handler");
  assert.ok(/authorization_type = "NONE"/.test(block), "explicitly unauthenticated");
  assert.equal(/authorizer_id/.test(block), false, "no authorizer attached");
  assert.ok(block.includes("integrations/${aws_apigatewayv2_integration.dashboard.id}"), "reuses the dashboard integration");
});

test("apigateway.tf: the token route is NOT in the Cognito-authorized dashboard_routes list, and no GET claim route exists", () => {
  const routes = tf.match(/dashboard_routes = \[([\s\S]*?)\]/)[1];
  assert.equal(routes.includes("/v1/leads/claim/token"), false, "must not be double-registered with the authorizer");
  assert.ok(routes.includes('"POST /v1/leads/claim"'), "session claim route unchanged");
  assert.equal(/GET \/v1\/leads\/claim/.test(tf), false, "a GET never claims");
  assert.equal((tf.match(/\/v1\/leads\/claim\/token/g) ?? []).length, 1, "registered exactly once");
});

test("apigateway.tf: the existing dashboard Lambda permission covers the new route (no new permission needed)", () => {
  const perms = tf.match(/apigw_lambdas = \{([\s\S]*?)\}/)[1];
  assert.ok(/dashboard\s*=\s*"dashboard"/.test(perms));
  assert.ok(/source_arn\s*=\s*"\$\{aws_apigatewayv2_api\.main\.execution_arn\}\/\*\/\*"/.test(tf), "permission is wildcard over routes");
});

test("app_hosting.tf: the app distribution serves /dashboard/claim.html as a plain S3 object — no edge auth in the way", () => {
  const dist = hosting.match(/resource "aws_cloudfront_distribution" "app" \{([\s\S]*?)\n\}/)[1];
  assert.equal(/function_association/.test(dist), false, "no CloudFront function (basic auth) on the app distribution");
  assert.ok(/allowed_methods\s*=\s*\["GET", "HEAD", "OPTIONS"\]/.test(dist), "static origin is read-only; the POST goes to the API host");
});
