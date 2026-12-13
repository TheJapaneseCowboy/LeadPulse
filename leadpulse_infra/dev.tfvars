# ─────────────────────────────────────────────────────────────────────────────
# dev.tfvars — DEV environment (dev.appointmentturn.com), SECONDARY/non-canonical.
# Usage: terraform plan -var-file=dev.tfvars   (under the dev backend)
#
#   • environment=dev            → resources named leadpulse-dev-*
#   • manage_shared_dns=false    → does NOT own the zone/email/SES/marketing/state
#                                  bucket; data-looks-up the appointmentturn.com
#                                  zone and adds only dev.* records.
#   • dashboard=dev.appointmentturn.com, api=api.dev., auth=auth.dev.
#
# Secrets are env-scoped: dev creates its OWN containers under leadpulse/dev/*
# (twilio, anthropic, stripe, crm/followupboss, crm/sierra, jwt/signing,
# cognito). Fill them with TEST values post-apply (see `terraform output
# secret_arns`). Prod's leadpulse/* secrets are untouched.
# ─────────────────────────────────────────────────────────────────────────────

project     = "leadpulse"
environment = "dev"
aws_region  = "us-east-1"

domain_root       = "appointmentturn.com"
manage_shared_dns = false

# Prod-like host split for dev WITHOUT owning the zone/SES:
#   marketing → dev.appointmentturn.com
#   dashboard → app.dev.appointmentturn.com
#   api/auth  → api.dev. / auth.dev. (unchanged)
enable_marketing_site = true

# Keep the dev shell private (edge Basic-Auth). export TF_VAR_site_basic_auth_password=...
enable_site_basic_auth = true
site_basic_auth_user   = "dev"

broker_callback_urls = [
  "https://app.dev.appointmentturn.com/dashboard",
  "https://app.dev.appointmentturn.com",
  "https://dev.appointmentturn.com",
]
agent_callback_urls = [
  "https://app.dev.appointmentturn.com/dashboard",
  "https://app.dev.appointmentturn.com",
]

ses_domain       = ""
ses_from_address = ""

cognito_user_pool_tier         = "ESSENTIALS"
cognito_advanced_security_mode = "OFF"
enable_dashboard_hosting       = true

alert_email           = "support@appointmentturn.com"
budget_thresholds_usd = [25, 50]

anthropic_model_qualify = "claude-haiku-4-5-20251001"
anthropic_model_complex = "claude-sonnet-4-6"
nurture_schedule        = "rate(1 hour)"
lpp_decay_schedule      = "cron(0 0 ? * MON *)"

# Google: supply via TF_VAR_google_client_id / TF_VAR_google_client_secret, and
# register https://auth.dev.appointmentturn.com/oauth2/idpresponse in the Google client.

# Kill switch (required in every env). OPEN in dev (2026-09-29) so the Solo
# plan can be exercised end to end (TC-1.x / founders preflight). Staging and
# prod stay paused until the full system test passes.
checkout_paused = false

# Dev simulator (simulator.tf): mock agents, leads, replies, claims, takeovers.
# Add the simulated tenant's team_id below (a tenant listed here never sends a
# real SMS or writes to a real Follow Up Boss account; remove it to unflag).
simulator_enabled  = true
simulated_team_ids = []

# COST (2026-12-12): one CloudTrail trail per ACCOUNT is free; a second one bills
# every management event again (~$5/mo). Prod keeps the trail (multi-region, so
# dev's API calls and Cognito failures are still recorded there); dev drops its
# copy, its Logs group and the dev cognito-auth-fail alarm.
enable_cloudtrail = false
