// Playwright configuration — two projects, picked with --project:
//
//   local-ui  The static website from code/ served by a throwaway local server.
//             No credentials, no network beyond localhost. Runs anywhere.
//   dev       The real dev portal. Needs E2E_API/E2E_APP (defaults below) and,
//             for the pricing-page test, the marketing-site Basic-Auth pair
//             (E2E_BASIC_USER / E2E_BASIC_PASS). Buys the Team plan with a Stripe
//             TEST card; the backend provisions a SIMULATED tenant (no Twilio
//             number, no carrier or CRM traffic, simulated registration) and the
//             suite deletes the account at the end.
//
// Secrets come from the environment only (CodeBuild injects them from
// Secrets Manager); nothing here or in tests/ holds a credential.
import { defineConfig, devices } from "@playwright/test";
import { env } from "./lib/env.mjs";

export default defineConfig({
  testDir: "./tests",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
    ["json", { outputFile: "test-results/results.json" }],
  ],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
  },
  projects: [
    {
      name: "local-ui",
      testDir: "./tests/local",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "dev",
      testDir: "./tests/dev",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: env.app,
        // Sent only when a server answers 401 (the marketing apex behind the
        // staging Basic-Auth lock); app.dev and api.dev never challenge.
        httpCredentials: env.basicUser ? { username: env.basicUser, password: env.basicPass } : undefined,
      },
    },
  ],
});
