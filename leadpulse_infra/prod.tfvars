# ─────────────────────────────────────────────────────────────────────────────
# prod.tfvars — PRODUCTION (appointmentturn.com)  [reference template]
#
# ⚠ ZERO-DIFF NOTE: the new multi-env variables DEFAULT to the production values
#   (domain_root=appointmentturn.com, manage_shared_dns=true,
#   enable_site_basic_auth=false), so production needs NO new tfvars to stay
#   byte-identical. If you already have a working terraform.tfvars for prod, KEEP
#   USING IT — you do not have to switch to this file.
#
# ⚠ CRITICAL — `environment` MUST MATCH YOUR LIVE STACK. Every resource name is
#   leadpulse-${environment}. If your deployed resources are named
#   leadpulse-dev-* (the original stack was labelled "dev"), set environment="dev"
#   here. Changing it RENAMES/REPLACES everything. Verify against AWS before apply:
#       aws lambda list-functions --query "Functions[].FunctionName" | grep leadpulse
#
# Usage (only if you adopt this file): terraform plan -var-file=prod.tfvars
# The FIRST thing to confirm is a ZERO-diff plan (see MULTI_ENV_GUIDE.md).
# ─────────────────────────────────────────────────────────────────────────────

# environment="prod" → canonical/production stack; resources become leadpulse-prod-*
project     = "leadpulse"
environment = "prod"
aws_region  = "us-east-1"

# Prod owns the shared zone, apex email, SES identity, marketing site, state bucket.
# This flag — not the env name — makes this the canonical env with bare hostnames
# (app./api./auth.appointmentturn.com). Keep it true for production.
domain_root       = "appointmentturn.com"
manage_shared_dns = true

# Prod is publicly reachable — no edge Basic-Auth lock.
enable_site_basic_auth = false

# Match your existing prod values below EXACTLY (your live broker client also
# carries the two localhost URLs — keep them so the Cognito client is zero-diff).
broker_callback_urls = [
  "http://localhost:3000",
  "http://localhost:5173",
  "https://app.appointmentturn.com/dashboard",
  "https://app.appointmentturn.com",
  "https://appointmentturn.com",
]
agent_callback_urls = ["http://localhost:3000", "http://localhost:5173"]

# If prod sends via SES, set these to your live values; otherwise leave as-is.
ses_domain       = "appointmentturn.com"
ses_from_address = "notifications@appointmentturn.com" # KAN-74: SES best practice — never send from no-reply@ (Reply-To: support@ set in code)

cognito_user_pool_tier         = "ESSENTIALS"
cognito_advanced_security_mode = "OFF"
enable_dashboard_hosting       = true

# alert_email: every CloudWatch alarm (via the alerts SNS topic) and every AWS Budget notification
alert_email           = "support@appointmentturn.com"
budget_thresholds_usd = [50, 100, 200]

anthropic_model_qualify = "claude-haiku-4-5-20251001"
anthropic_model_complex = "claude-sonnet-4-6"
nurture_schedule        = "rate(1 hour)"
lpp_decay_schedule      = "cron(0 0 ? * MON *)"

# Google federation — supply via TF_VAR_google_client_id / TF_VAR_google_client_secret.

# 2026-09-29: no subscriptions until full system test passes (Karoly). Flip to
# false (or delete this line) + release to reopen checkout for the founders launch.
checkout_paused = false # 2026-10-12: Team pilot is self-serve (pay by card, onboard, register texting from the dashboard)

# Dev simulator: never in this environment (simulator.tf).
simulator_enabled = false
