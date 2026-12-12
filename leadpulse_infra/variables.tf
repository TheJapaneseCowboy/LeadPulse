variable "project" {
  description = "Short project name used as resource prefix."
  type        = string
  default     = "leadpulse"
}

variable "environment" {
  description = "Deployment stage: dev | staging | prod"
  type        = string
  default     = "dev"
}

variable "aws_region" {
  description = "Primary AWS deployment region."
  type        = string
  default     = "us-east-1"
}

# ── Lambda ────────────────────────────────────────────────────────────────────
variable "lambda_runtime" {
  description = "Lambda Node.js runtime."
  type        = string
  default     = "nodejs20.x"
}

variable "lambda_log_retention_days" {
  description = "CloudWatch log group retention for all Lambda functions."
  type        = number
  default     = 30 # Security spec §10: 30-day retention
}

# ── AI Models ─────────────────────────────────────────────────────────────────
variable "anthropic_model_qualify" {
  description = "Claude model for initial lead qualification (fast + cheap)."
  type        = string
  default     = "claude-haiku-4-5-20251001"
}

variable "anthropic_model_complex" {
  description = "Claude model escalated to for complex conversations."
  type        = string
  default     = "claude-sonnet-4-6"
}

# ── Email ─────────────────────────────────────────────────────────────────────
variable "ses_domain" {
  description = "Domain to verify in SES (e.g. mail.leadpulse.ai). Leave empty to skip."
  type        = string
  default     = ""
}

variable "ses_from_address" {
  description = "Default From address for outbound emails."
  type        = string
  default     = ""
}

# ── Cognito callback URLs ─────────────────────────────────────────────────────
variable "broker_callback_urls" {
  description = "OAuth callback URLs for the broker dashboard application."
  type        = list(string)
  default = [
    "http://localhost:3000",
    "http://localhost:5173",
    "https://app.appointmentturn.com/dashboard",
    "https://app.appointmentturn.com",
    "https://appointmentturn.com"
  ]
}

variable "agent_callback_urls" {
  description = "OAuth callback URLs for the agent dashboard application."
  type        = list(string)
  default     = ["http://localhost:3000", "http://localhost:5173"]
}

# ── KMS ───────────────────────────────────────────────────────────────────────
variable "kms_deletion_window_days" {
  description = "Days before a deleted KMS key is permanently removed (7–30)."
  type        = number
  default     = 14
}

# ── Security / Cognito ────────────────────────────────────────────────────────
variable "cognito_user_pool_tier" {
  description = "Cognito feature plan. ESSENTIALS enables access-token customization (required). PLUS enables threat protection."
  type        = string
  default     = "ESSENTIALS"
  validation {
    condition     = contains(["LITE", "ESSENTIALS", "PLUS"], var.cognito_user_pool_tier)
    error_message = "Must be LITE, ESSENTIALS, or PLUS."
  }
}

variable "cognito_advanced_security_mode" {
  description = "Threat protection level: OFF (ESSENTIALS), AUDIT or ENFORCED (PLUS tier required)."
  type        = string
  default     = "OFF"
  validation {
    condition     = contains(["OFF", "AUDIT", "ENFORCED"], var.cognito_advanced_security_mode)
    error_message = "Must be OFF, AUDIT, or ENFORCED."
  }
}

# ── Dashboard hosting ─────────────────────────────────────────────────────────
variable "enable_dashboard_hosting" {
  description = "Provision S3 + CloudFront for the React admin dashboard."
  type        = bool
  default     = true
}

# ── Marketing site (per-env opt-in) ───────────────────────────────────────────
variable "enable_marketing_site" {
  description = <<-EOT
    Give THIS environment a prod-like host split: a public marketing site at the
    env apex (e.g. dev.appointmentturn.com) and the dashboard moved to app.<apex>
    (e.g. app.dev.appointmentturn.com). Prod already gets the marketing site by
    owning the shared DNS (manage_shared_dns=true); this flag lets a NON-canonical
    env (dev) opt in WITHOUT owning the zone/SES/email. Leave false for staging so
    it stays dashboard-only on its apex. Prod ignores this (driven by manage_shared_dns).
  EOT
  type        = bool
  default     = false
}

# ── Monitoring ────────────────────────────────────────────────────────────────
variable "alert_email" {
  description = "Email for budget over-run + Lambda error alerts. Leave empty to skip."
  type        = string
  default     = ""
}

variable "budget_thresholds_usd" {
  description = "Monthly cost thresholds (USD) that trigger a budget alert."
  type        = list(number)
  default     = [50, 100, 200]
}

# ── Nurture schedule ──────────────────────────────────────────────────────────
variable "nurture_schedule" {
  description = "EventBridge schedule expression for the nurture drip sweep."
  type        = string
  default     = "rate(1 hour)"
}

variable "lpp_decay_schedule" {
  description = "EventBridge cron for the weekly LPP score decay (every Monday 00:00 UTC)."
  type        = string
  default     = "cron(0 0 ? * MON *)"
}

variable "checkout_paused" {
  description = "Kill switch: when true the checkout lambda refuses ALL new subscriptions (503 checkout_paused) and the site shows Coming soon on subscribe CTAs. NO DEFAULT on purpose: every environment must declare it in its tfvars, so no env can silently launch open."
  type        = bool
}

# ── Dev simulator (simulator.tf) ──────────────────────────────────────────────
variable "simulator_enabled" {
  description = "Deploy the dev-only simulator Lambda + schedule. NO DEFAULT on purpose: every environment declares it; prod and staging set false (zero resources)."
  type        = bool
}

variable "simulated_team_ids" {
  description = "Tenants the simulator flags `simulated` and fills with mock data. Their SMS and FUB traffic is captured, never sent. Empty = the simulator runs but does nothing."
  type        = list(string)
  default     = []
}

variable "simulator_schedule" {
  description = "EventBridge schedule for the simulator tick."
  type        = string
  default     = "rate(15 minutes)"
}

variable "simulator_daily_leads" {
  description = "Average new mock leads per simulated tenant per day."
  type        = number
  default     = 3.5
}

# ── Cost toggles (2026-12-12) ─────────────────────────────────────────────────
variable "enable_cloudtrail" {
  description = "Create this environment's CloudTrail trail (+ Logs group, role, cognito-auth-fail alarm). The FIRST copy of management events in an account is free; every further trail bills again. Keep true in exactly one environment (prod); dev sets false."
  type        = bool
  default     = true
}
