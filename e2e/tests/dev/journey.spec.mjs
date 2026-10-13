// The basic customer journey on the DEV portal, end to end:
//   pay (Stripe TEST card) → create the login → dashboard checklist →
//   choose lead sources → add agents → submit business-texting registration
//   (simulated) → lead texting ACTIVE → delete the account.
//
// The purchase is flagged e2e, so the backend provisions a SIMULATED tenant:
// no Twilio number is bought, no registration is filed with the carriers, no
// text leaves the system, no Follow Up Boss call is made. Everything the test
// asserts is what a real customer would see, minus the provider side effects.
import { test, expect } from "@playwright/test";
import { env, requireDev } from "../../lib/env.mjs";
import { api, createE2ECheckout, deleteAccount } from "../../lib/api.mjs";
import { payWithTestCard } from "../../lib/stripe.mjs";

test.describe.configure({ mode: "serial" });

let cleanupRequest = null;

test.afterAll(async () => {
  if (cleanupRequest) {
    const status = await deleteAccount(cleanupRequest);
    console.log(`[e2e] account delete → ${status}`);
  }
});

test("Team purchase → onboarding → setup → registration → active → delete", async ({ page }) => {
  requireDev();
  test.setTimeout(10 * 60_000);
  cleanupRequest = page.request;

  await test.step("1. open a Team checkout (e2e) and pay with the Stripe TEST card", async () => {
    const url = await createE2ECheckout(page.request);
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    await page.goto(url);
    await payWithTestCard(page);
    expect(new URL(page.url()).searchParams.get("session_id")).toMatch(/^cs_test_/);
  });

  await test.step("2. onboarding screen: verified payment → create the login → signed in", async () => {
    const form = page.locator("#onboarding");
    await expect(form).toBeVisible({ timeout: 60_000 }); // polls /start until the webhook has provisioned
    await expect(page.locator("#ob-sub")).toHaveText(/create your login/i, { timeout: 60_000 });
    await page.fill("#ob-email", env.email);
    await page.fill("#ob-email2", env.email);
    await page.fill("#ob-name", env.name);
    await page.fill("#ob-phone", env.phone);
    await page.fill("#ob-phone2", env.phone);
    await page.fill("#ob-pass", env.password);
    await page.fill("#ob-pass2", env.password);
    await page.click("#ob-submit");
    await expect(page.locator("#app")).toBeVisible({ timeout: 60_000 });
    const status = await api(page.request, "GET", "/v1/team/status");
    expect(status.status).toBe(200);
    expect(status.json.simulated).toBe(true);              // e2e tenant, never a real one
    expect(status.json.onboarding_complete).toBe(true);
    expect(status.json.subscription_status).toBe("active");
    expect(status.json.activation.lead_texting_active).toBe(false);
  });

  await test.step("3. setup checklist shows Payment + Account done and one next action", async () => {
    await expect(page.locator("#setup-card")).toBeVisible();
    await expect(page.locator("#setup-chip")).toHaveText(/not active yet/i);
    const items = page.locator("#setup-steps li");
    await expect(items).toHaveCount(7);
    await expect(items.nth(0)).toHaveClass(/done/);   // Payment
    await expect(items.nth(1)).toHaveClass(/done/);   // Account
    await expect(page.locator("#setup-next")).toContainText(/next:/i);
  });

  await test.step("4. choose lead sources on the Follow Up Boss card", async () => {
    await expect(page.locator("#fub-chip")).toHaveText(/connected/i); // simulated tenant reads as connected
    await expect(page.locator("#intake")).toBeVisible();
    await expect(page.locator("#intake-chip")).toHaveText(/none yet/i);
    await page.fill("#intake-sources", "Zillow, Website");
    await page.click("#intake-save");
    await expect(page.locator("#intake-chip")).toHaveText(/2 sources/i);
    await expect(page.locator("#intake-msg")).toContainText(/saved/i);
    const r = await api(page.request, "GET", "/v1/config/fub-intake");
    expect(r.json.sources).toEqual(["zillow", "website"]);
  });

  await test.step("5. add three agents on the Team page", async () => {
    await page.goto(`${env.app}/dashboard/team.html`);
    await expect(page.locator("#add-form")).toBeVisible({ timeout: 30_000 });
    for (const a of env.agents) {
      await page.fill("#a-name", a.name);
      await page.fill("#a-phone", a.phone);
      await page.fill("#a-email", a.email);
      await page.click("#add-btn");
      await expect(page.locator("#roster")).toContainText(a.name, { timeout: 20_000 });
    }
    const r = await api(page.request, "GET", "/v1/agents");
    expect(r.json.agents.length).toBe(3);
  });

  await test.step("6. submit the business texting registration (simulated → live)", async () => {
    await page.goto(`${env.app}/dashboard`);
    await expect(page.locator("#app")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator("#reg-card")).toBeVisible({ timeout: 30_000 });
    await page.click("#reg-open");
    await expect(page.locator("#reg-form")).toBeVisible();
    for (const [name, value] of Object.entries(env.business)) {
      const field = page.locator(`#reg-form [name="${name}"]`).first();
      if (!(await field.count())) continue; // fields not rendered for this business type
      const tag = await field.evaluate((el) => el.tagName);
      if (tag === "SELECT") await field.selectOption(value); else await field.fill(value);
    }
    for (const id of ["reg-consent_attested", "reg-no_purchased_lists", "reg-terms_accepted"]) await page.check(`#${id}`);
    await page.click("#reg-submit");
    await expect.poll(async () => (await api(page.request, "GET", "/v1/team/registration")).json?.registration?.status, { timeout: 30_000 }).toBe("live");
  });

  await test.step("7. lead texting is ACTIVE — derived, not clicked", async () => {
    await page.reload();
    await expect(page.locator("#app")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator("#setup-chip")).toHaveText(/^active$/i, { timeout: 30_000 });
    const status = await api(page.request, "GET", "/v1/team/status");
    expect(status.json.activation.lead_texting_active).toBe(true);
    expect(status.json.activation.missing).toEqual([]);
    expect(status.json.a2p_status).toBe("live");
  });

  await test.step("8. delete the account; the session no longer works", async () => {
    const del = await deleteAccount(page.request);
    expect([200, 202]).toContain(del);
    cleanupRequest = null;
    const after = await api(page.request, "GET", "/v1/team/status");
    expect([401, 403, 404]).toContain(after.status);
  });
});
