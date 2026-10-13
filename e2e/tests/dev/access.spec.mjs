// No product access before a verified payment — exercised against the live
// dev API with nothing but a browser context (no cookies, no secrets).
import { test, expect } from "@playwright/test";
import { env, requireDev } from "../../lib/env.mjs";
import { api } from "../../lib/api.mjs";

test("the dashboard shows the sign-in gate, not the app, without a session", async ({ page }) => {
  requireDev();
  await page.goto(`${env.app}/dashboard`);
  await expect(page.locator("#gate")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#setup-card")).toBeHidden();
});

test("protected product APIs refuse an anonymous caller", async ({ request }) => {
  requireDev();
  for (const [method, path] of [["GET", "/v1/team/status"], ["GET", "/v1/agents"], ["GET", "/v1/config/fub-intake"], ["GET", "/v1/team/registration"], ["GET", "/v1/leads"]]) {
    const r = await api(request, method, path);
    expect([401, 403], `${method} ${path}`).toContain(r.status);
  }
});

test("a made-up checkout session (forged success redirect) cannot start onboarding", async ({ request }) => {
  requireDev();
  const r = await api(request, "POST", "/v1/onboarding/start", { session_id: "cs_test_i_made_this_up" });
  expect(r.status).toBe(404);
  expect(r.json?.token).toBeUndefined();
});

test("a forged resume link is rejected", async ({ request }) => {
  requireDev();
  const forged = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0IjoiVEVBTS14IiwiZXhwIjo5OTk5OTk5OTk5fQ.c2lnbmVkLXdpdGgtdGhlLXdyb25nLWtleQ";
  const r = await api(request, "POST", "/v1/onboarding/start", { onboard_token: forged });
  expect(r.status).toBe(401);
});

test("checkout refuses an unknown plan and ignores the e2e flag for it", async ({ request }) => {
  requireDev();
  const r = await api(request, "POST", "/v1/checkout/session", { plan: "enterprise", e2e: true });
  expect(r.status).toBe(400);
});
