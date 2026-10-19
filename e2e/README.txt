AppointmentTurn end-to-end suite (Playwright)
=============================================

Two projects (playwright.config.mjs):

  local-ui   The static website from code/ served by a throwaway local server.
             No credentials, no network. Runs anywhere:
               cd e2e && npm ci && npx playwright install chromium && npm run test:local

  dev        The real DEV portal. The journey buys the Team plan with the Stripe
             TEST card (4242 4242 4242 4242) through a checkout flagged e2e, so the
             backend provisions a SIMULATED tenant: no Twilio number is bought,
             no registration is filed with the carriers, no text leaves the
             system, no Follow Up Boss call is made. The suite deletes the
             account at the end (afterAll) even when a step fails.
               cd e2e && npm run test:dev

Environment (dev project). Defaults in lib/env.mjs; secrets never in the repo:
  E2E_API          https://api.dev.appointmentturn.com
  E2E_APP          https://app.dev.appointmentturn.com
  E2E_SITE         https://dev.appointmentturn.com  (marketing apex, Basic-Auth)
  E2E_BASIC_USER   Basic-Auth user for the marketing apex (pricing test only)
  E2E_BASIC_PASS   Basic-Auth password (pricing test only; skipped when absent)
  E2E_EMAIL_BASE   mailbox for the run's e-mails, default support+e2e@appointmentturn.com
  E2E_RUN_ID       optional; otherwise date + random, used in e-mails and names

What the dev journey asserts, in order:
  1. POST /v1/checkout/session {plan:"team", e2e:true} → Stripe URL; the Stripe
     page shows TEST MODE, the 20-day provisional trial and $497.00 due after
     it; pay with the test card.
  2. Redirect to the dashboard; onboarding screen polls /start until the webhook
     has provisioned; create the login; signed in; status says simulated:true.
  3. Setup checklist: Payment + Account done, one next action, "Not active yet".
  4. Lead sources saved on the FUB card (reads back lowercased).
  5. Three agents added on the Team page.
  6. Business texting registration submitted → simulated → live.
  7. Checklist "Active"; /v1/team/status activation.lead_texting_active = true.
  8. Account deleted; the session no longer works.

Safety:
  - Only the Stripe published test card; the dev Stripe key is test mode.
  - The e2e flag is honoured only when ENVIRONMENT != prod, in checkout AND in
    the webhook (lambda_src/stripe_webhook/verify.mjs isE2ESession).
  - Phones are in the +1 500 555 fictional block; sms_provider treats them as
    simulated even if a code path forgot the tenant flag.
  - Registration for simulated tenants never calls Trust Hub
    (dashboard/index.mjs POST /v1/team/registration, team.simulated branch).

CI (cicd/):
  - cicd/gates/buildspec_e2e.yml runs the dev project in the leadpulse-cicd-e2e-dev
    CodeBuild project; results (JSON + HTML report) go to the artifacts bucket
    under gate-verdicts/e2e/<date>/.
  - Triggered at the end of Gate-Dev (every dev deployment) and by an EventBridge
    schedule every morning; the scheduled run exits early with SKIP when nothing
    was deployed to dev since the last run (cicd/gates/e2e_should_run.mjs).
  - Basic-Auth credentials come from the Secrets Manager secret leadpulse/dev/e2e
    (keys: basic_auth_user, basic_auth_password, email_base).
