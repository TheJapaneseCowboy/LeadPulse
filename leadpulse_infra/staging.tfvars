# ─────────────────────────────────────────────────────────────────────────────
# staging.tfvars — STAGING environment (staging.appointmentturn.com)
# Usage: terraform plan  -var-file=staging.tfvars
#        terraform apply -var-file=staging.tfvars
#
# Isolation from prod:
#   • environment=staging  → all resources named leadpulse-staging-* (no collision)
#   • manage_shared_dns=false → staging does NOT create the Route53 zone, apex
#     email records, SES identity, marketing site, or the state bucket. It
#     data-looks-up the existing appointmentturn.com zone and adds only staging.*
#     records.
#   • Hostnames derive to: dashboard=staging.appointmentturn.com,
#     api=api.staging.appointmentturn.com, auth=auth.staging.appointmentturn.com.
# ─────────────────────────────────────────────────────────────────────────────

project     = "leadpulse"
environment = "staging"
aws_region  = "us-east-1"

# Same apex/zone as prod; staging only adds staging.* records into it.
domain_root       = "appointmentturn.com"
manage_shared_dns = false

# Keep the staging shell private. The dashboard data is Cognito-protected at the
# API layer; this edge Basic-Auth lock keeps the whole staging site non-public.
# Supply the password out-of-band:  export TF_VAR_site_basic_auth_password=...
enable_site_basic_auth = true
site_basic_auth_user   = "staging"

# Cognito callback/logout URLs for the staging dashboard + managed login.
broker_callback_urls = [
  "https://staging.appointmentturn.com/dashboard",
  "https://staging.appointmentturn.com",
]
agent_callback_urls = [
  "https://staging.appointmentturn.com/dashboard",
  "https://staging.appointmentturn.com",
]

# Staging uses Cognito's default email sender (no SES identity needed).
ses_domain       = ""
ses_from_address = ""

# Cognito: ESSENTIALS enables the access-token customization the pretoken trigger
# needs. Advanced security OFF (turn to AUDIT/ENFORCED with the Plus plan later).
cognito_user_pool_tier         = "ESSENTIALS"
cognito_advanced_security_mode = "OFF"

enable_dashboard_hosting = true

# Optional: a staging alerts inbox. Leave "" to skip email alerts.
alert_email           = ""
budget_thresholds_usd = [25, 50]

# AI models + schedules — same as prod defaults.
anthropic_model_qualify = "claude-haiku-4-5-20251001"
anthropic_model_complex = "claude-sonnet-4-6"
nurture_schedule        = "rate(1 hour)"
lpp_decay_schedule      = "cron(0 0 ? * MON *)"

# Google federation (required vars — supply via environment, NEVER commit):
#   export TF_VAR_google_client_id=...
#   export TF_VAR_google_client_secret=...
# Register https://auth.staging.appointmentturn.com/oauth2/idpresponse as an
# authorized redirect URI in the Google OAuth client before staging Google login.

# Kill switch (required): no subscriptions in staging.
checkout_paused = true

# Dev simulator: never in this environment (simulator.tf).
simulator_enabled = false
