// Local, no-network checks of the static site as shipped in code/website —
// the same files Deploy-Dev syncs. Runs anywhere with `npm run test:local`.
import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { startStaticServer } from "../../lib/static_server.mjs";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../..");
let server;
test.beforeAll(async () => { server = await startStaticServer(REPO); });
test.afterAll(async () => { await server?.close(); });

test.beforeEach(async ({ page }) => {
  // The site never needs the network for these checks: block everything off-host.
  await page.route((url) => !url.href.startsWith(server.url), (route) => route.abort());
});

test("Team page sells the $497 plan with the trial from texting approval, no pilot framing", async ({ page }) => {
  await page.goto(`${server.url}/subpages/team.html`);
  await expect(page.locator("h1")).toContainText(/every lead answered/i);
  await page.$$eval("details", (ds) => ds.forEach((d) => { d.open = true; })); // FAQ answers are collapsed by default
  const body = await page.locator("body").innerText();
  expect(body).toMatch(/\$497/);
  expect(body).toMatch(/7-day free trial from texting approval/i);
  expect(body).toMatch(/charged \$497 on day 20/i);
  expect(body).not.toMatch(/charged today|no free trial/i);
  expect(body).not.toMatch(/supervised|pilot|request a pilot/i);
  expect(body).toMatch(/1\. Pay/i);
  expect(body).toMatch(/3\. Register/i);
  await expect(page.locator('button[data-plan="team"]')).toHaveCount(1);
});

test("consent gate: clicking Start without agreeing shows the message and sends nothing", async ({ page }) => {
  let checkoutCalls = 0;
  await page.route("**/v1/checkout/session", (route) => { checkoutCalls++; route.abort(); });
  await page.goto(`${server.url}/subpages/team.html`);
  await page.locator('button[data-plan="team"]').click();
  await expect(page.locator("#trial-msg")).toContainText(/agree to the terms/i);
  expect(checkoutCalls).toBe(0);
});

test("with consent the button posts exactly { plan: \"team\" } to the checkout API", async ({ page }) => {
  let posted = null;
  await page.route("**/v1/checkout/session", async (route) => {
    posted = route.request().postDataJSON();
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "checkout_paused" }) });
  });
  page.on("dialog", (d) => d.dismiss());
  await page.goto(`${server.url}/subpages/team.html`);
  await page.check("#trial-consent");
  await page.locator('button[data-plan="team"]').click();
  await expect.poll(() => posted).toEqual({ plan: "team" });
});

test("homepage pricing card: Team at $497 with the checkout button; Solo link present", async ({ page }) => {
  await page.goto(`${server.url}/`);
  const card = page.locator(".price-card", { has: page.locator("#team-cta") });
  await expect(card).toContainText("$497");
  await expect(card.locator("#team-cta")).toHaveAttribute("data-plan", "team");
  await expect(page.locator("#solo-cta")).toBeVisible();
});
