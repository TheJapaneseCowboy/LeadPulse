// Stripe hosted Checkout (test mode) — fill the published test card and submit.
// Selectors follow Stripe's hosted page; each has a fallback by role/label so a
// cosmetic change on Stripe's side fails with a clear message, not a silent hang.
import { expect } from "@playwright/test";
import { env } from "./env.mjs";

async function fill(page, candidates, value, label) {
  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.count()) { await loc.fill(value); return; }
  }
  throw new Error(`Stripe checkout: could not find the ${label} field`);
}

export async function assertTeamPriceOnCheckout(page) {
  // Stripe TEST mode shows a "TEST MODE" ribbon. Since the card-on-file billing
  // flow (checkout/trial.mjs PROVISIONAL_TRIAL_DAYS = 20) every plan opens with
  // a provisional trial, so the hosted page shows the trial wording and $497.00
  // as the amount due after it. Same expectation as tests/dev/pricing.spec.mjs;
  // a checkout with no trial line means the trial was lost at session creation.
  await expect(page.getByText(/test mode/i).first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText("$497.00").first()).toBeVisible();
  await expect(page.getByText(/20 days free|free for 20 days|trial/i).first()).toBeVisible();
}

export async function payWithTestCard(page) {
  await assertTeamPriceOnCheckout(page);
  await fill(page, ["#email", "input[name=email]"], env.email, "email");
  // Link (Stripe's wallet) may offer itself; the card form is always reachable.
  const useCard = page.getByRole("button", { name: /pay with card|card/i }).first();
  if (await useCard.count() && !(await page.locator("#cardNumber").count())) { try { await useCard.click({ timeout: 3_000 }); } catch { /* already on card form */ } }
  await fill(page, ["#cardNumber", "input[name=cardNumber]"], env.card.number, "card number");
  await fill(page, ["#cardExpiry", "input[name=cardExpiry]"], env.card.expiry, "expiry");
  await fill(page, ["#cardCvc", "input[name=cardCvc]"], env.card.cvc, "CVC");
  await fill(page, ["#billingName", "input[name=billingName]"], env.card.name, "cardholder name");
  const country = page.locator("#billingCountry, select[name=billingCountry]").first();
  if (await country.count()) { try { await country.selectOption("US"); } catch { /* preselected */ } }
  const zip = page.locator("#billingPostalCode, input[name=billingPostalCode]").first();
  if (await zip.count()) await zip.fill(env.card.zip);
  const save = page.locator("#enableStripePass, input[name=enableStripePass]").first();
  if (await save.count() && await save.isChecked().catch(() => false)) await save.uncheck().catch(() => {});
  await page.getByRole("button", { name: /subscribe|pay|start/i }).first().click();
  // Stripe processes, then redirects to the app's success URL (dashboard?session_id=...).
  await page.waitForURL((u) => u.href.startsWith(env.app) && u.searchParams.has("session_id"), { timeout: 90_000 });
}
