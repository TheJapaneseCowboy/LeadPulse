// The public Team page on the dev marketing site (behind the staging
// Basic-Auth lock → needs E2E_BASIC_USER / E2E_BASIC_PASS; skipped otherwise).
// Checks the offer a visitor sees and that the button reaches Stripe with the
// right amount. The Stripe session is NOT paid here (that is journey.spec.mjs).
import { test, expect } from "@playwright/test";
import { env, requireDev } from "../../lib/env.mjs";

test.skip(!env.basicUser, "E2E_BASIC_USER / E2E_BASIC_PASS not set: the dev marketing site is behind Basic-Auth");

test("Team page: $497/month, 7-day trial from texting approval, online setup; the button starts a $497 Stripe checkout", async ({ page }) => {
  requireDev();
  await page.goto(`${env.site}/subpages/team.html`);
  await expect(page.locator("h1")).toContainText(/every lead answered/i);
  await expect(page.getByRole("button", { name: /start team plan — \$497\/month/i })).toBeVisible();
  await page.$$eval("details", (ds) => ds.forEach((d) => { d.open = true; })); // FAQ answers are collapsed by default
  const body = await page.locator("body").innerText();
  expect(body).toMatch(/7-day free trial from texting approval/i);
  expect(body).toMatch(/charged \$497 on day 20/i);
  expect(body).not.toMatch(/charged today|no free trial/i);
  expect(body).not.toMatch(/supervised|pilot/i);
  expect(body).toMatch(/lead texting starts automatically after setup and business-texting approval/i);

  // Consent gate: without the checkbox the button must not start a checkout.
  await page.getByRole("button", { name: /start team plan/i }).first().click();
  await expect(page.locator("#trial-msg")).toContainText(/agree to the terms/i);

  // With consent: a checkout session is created and the browser lands on Stripe showing $497.00 after the provisional trial.
  await page.check("#trial-consent");
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/v1/checkout/session")),
    page.getByRole("button", { name: /start team plan/i }).first().click(),
  ]);
  expect(res.status(), "checkout session must open (503 means the dev Team price is not $497 or checkout is paused)").toBe(200);
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 45_000 });
  await expect(page.getByText(/test mode/i).first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText("$497.00").first()).toBeVisible();
  await expect(page.getByText(/20 days free|free for 20 days|trial/i).first()).toBeVisible();
});

test("pricing card on the homepage shows the Team plan at $497 with the same button", async ({ page }) => {
  requireDev();
  await page.goto(`${env.site}/#pricing`);
  const card = page.locator(".price-card", { has: page.locator("#team-cta") });
  await expect(card).toContainText("$497");
  await expect(card.locator("#team-cta")).toHaveText(/start team plan — \$497\/month/i);
  await expect(card).toContainText(/7-day free trial from texting approval/i);
});
