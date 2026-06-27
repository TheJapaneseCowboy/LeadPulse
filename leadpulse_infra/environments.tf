# ═══════════════════════════════════════════════════════════════════════════════
#  environments.tf — multi-environment wiring (prod + staging in ONE account)
# ═══════════════════════════════════════════════════════════════════════════════
#  GOAL: keep production EXACTLY as it is, and add an isolated `staging`
#  environment reachable at staging.appointmentturn.com, gated by Cognito login.
#
#  HOW IT STAYS PROD-SAFE:
#    • Resource NAMES are already environment-scoped (local.prefix =
#      leadpulse-${environment}), so nothing name-collides across envs.
#    • Every hostname below resolves to TODAY'S literal when environment == "prod"
#      (the "prod-neutral" invariant), so a prod `terraform plan` shows no domain
#      changes.
#    • Account-global singletons (the Route53 zone, apex email records, SES
#      identity, marketing site) are owned by prod ONLY, via count + `moved`
#      blocks. Staging data-looks-up the zone and adds only staging.* records.
#    • State is separated per environment (see backend.tf + *.tfbackend).
#
#  HOSTNAME SCHEME
#    ┌────────────┬──────────────────────────────┬──────────────────────────────────┐
#    │            │ prod                         │ staging                          │
#    ├────────────┼──────────────────────────────┼──────────────────────────────────┤
#    │ site (mktg)│ appointmentturn.com (+www)   │ (not deployed — staging is app-only) │
#    │ dashboard  │ app.appointmentturn.com      │ staging.appointmentturn.com       │
#    │ api        │ api.appointmentturn.com      │ api.staging.appointmentturn.com   │
#    │ auth       │ auth.appointmentturn.com     │ auth.staging.appointmentturn.com  │
#    └────────────┴──────────────────────────────┴──────────────────────────────────┘
# ═══════════════════════════════════════════════════════════════════════════════

locals {
  # The CANONICAL (production) environment is whichever one OWNS the shared DNS —
  # NOT the literal string "prod". The live production stack is named "dev"
  # (leadpulse-dev-*), so keying on the env NAME mis-classifies prod and tries to
  # rename app./api./auth. to dev.* (cert + domain replacement). Canonical = bare
  # hostnames; every other env (manage_shared_dns=false) is prefixed
  # (e.g. staging.appointmentturn.com).
  is_canonical = var.manage_shared_dns

  # Apex of this environment's namespace.
  #   prod    → appointmentturn.com
  #   staging → staging.appointmentturn.com
  env_apex = local.is_canonical ? var.domain_root : "${var.environment}.${var.domain_root}"

  # Whether THIS env serves a public marketing site. Prod gets it by owning the
  # shared DNS; a NON-canonical env (dev) can opt in via var.enable_marketing_site
  # WITHOUT owning the zone/SES. Staging leaves it false (dashboard-only on apex).
  marketing_enabled = local.manage_shared_dns || var.enable_marketing_site

  # Public marketing site host (apex + www). Canonical → bare apex literals
  # (prod zero-diff); a non-canonical marketing env → its own env apex (dev.*).
  site_host = local.is_canonical ? var.domain_root : local.env_apex
  www_host  = local.is_canonical ? "www.${var.domain_root}" : "www.${local.env_apex}"

  # Cognito-protected dashboard.
  #   prod                       → app.appointmentturn.com
  #   dev (enable_marketing_site)→ app.dev.appointmentturn.com (apex freed for marketing)
  #   staging                    → staging.appointmentturn.com (unchanged)
  dashboard_host = local.is_canonical ? "app.${var.domain_root}" : (var.enable_marketing_site ? "app.${local.env_apex}" : local.env_apex)

  # API custom domain.
  #   prod    → api.appointmentturn.com
  #   staging → api.staging.appointmentturn.com
  api_host = local.is_canonical ? "api.${var.domain_root}" : "api.${local.env_apex}"

  # Cognito managed-login host + passkey relying-party id.
  #   prod    → auth.appointmentturn.com
  #   staging → auth.staging.appointmentturn.com
  auth_host = local.is_canonical ? "auth.${var.domain_root}" : "auth.${local.env_apex}"

  # CORS origins allowed by the HTTP API.
  #   prod → apex + www + app   (original 3 origins, unchanged)
  #   dev  → its own apex + www + app   (marketing split)
  #   else → its own dashboard origin only
  cors_origins_prod = [
    "https://${var.domain_root}",
    "https://www.${var.domain_root}",
    "https://app.${var.domain_root}",
  ]
  cors_origins_marketing = [
    "https://${local.env_apex}",
    "https://www.${local.env_apex}",
    "https://app.${local.env_apex}",
  ]
  cors_origins = local.is_canonical ? local.cors_origins_prod : (var.enable_marketing_site ? local.cors_origins_marketing : ["https://${local.dashboard_host}"])

  # Public base URLs used by Lambdas for claim links / redirects (env-correct).
  app_base_url      = "https://${local.dashboard_host}"
  api_base_url      = "https://${local.api_host}"
  dashboard_url     = "https://${local.dashboard_host}/dashboard"
  fub_redirect_uri  = "https://${local.api_host}/v1/crm/fub/oauth/redirect"
  gcal_redirect_uri = "https://${local.api_host}/v1/calendar/google/oauth/callback"

  # ACM SANs for this environment's edge certificate (us-east-1, used by
  # CloudFront + API Gateway). cert_sans[0] is the cert primary domain.
  #   prod → apex + www + app + api   (original 4-SAN set, unchanged)
  #   dev  → its own apex + www + app + api   (marketing split)
  #   else → its own dashboard + api
  cert_sans_prod = [
    var.domain_root,
    "www.${var.domain_root}",
    "app.${var.domain_root}",
    "api.${var.domain_root}",
  ]
  cert_sans_marketing = [
    local.env_apex,
    "www.${local.env_apex}",
    local.dashboard_host,
    local.api_host,
  ]
  cert_sans_dashboard_only = [
    local.dashboard_host,
    local.api_host,
  ]
  cert_sans = local.is_canonical ? local.cert_sans_prod : (var.enable_marketing_site ? local.cert_sans_marketing : local.cert_sans_dashboard_only)

  # Whether THIS environment owns the shared, account-global DNS + SES + the
  # public marketing site. Exactly one environment (prod) should set this true.
  manage_shared_dns = var.manage_shared_dns

  # The hosted-zone id to write records into: prod manages the zone; every other
  # environment looks it up.
  zone_id = local.manage_shared_dns ? aws_route53_zone.turn[0].zone_id : data.aws_route53_zone.shared[0].zone_id
}

# Non-managing environments (staging) reference the existing zone read-only.
data "aws_route53_zone" "shared" {
  count        = local.manage_shared_dns ? 0 : 1
  name         = "${var.domain_root}."
  private_zone = false
}

# ── Multi-environment outputs ──────────────────────────────────────────────────
output "environment" {
  description = "Active environment for this state."
  value       = var.environment
}

output "dashboard_custom_url" {
  description = "Cognito-protected dashboard URL for this environment."
  value       = "https://${local.dashboard_host}"
}

output "api_custom_url" {
  description = "Custom-domain API base URL for this environment."
  value       = "https://${local.api_host}"
}

output "auth_login_host" {
  description = "Cognito managed-login host for this environment."
  value       = local.auth_host
}

output "owns_shared_dns" {
  description = "Whether this environment owns the shared Route53 zone / email / SES / marketing site."
  value       = local.manage_shared_dns
}

# ── Multi-environment variables ────────────────────────────────────────────────
variable "domain_root" {
  description = "Apex domain that owns the Route53 zone. All env hostnames derive from this."
  type        = string
  default     = "appointmentturn.com"
}

variable "manage_shared_dns" {
  description = <<-EOT
    Whether THIS environment owns the account-global, shared resources: the
    Route53 hosted zone, the apex email records (MX/SPF/DMARC/DKIM), the SES
    domain identity, and the public marketing site. Set true for EXACTLY ONE
    environment (prod). Staging sets this false and data-looks-up the zone.
  EOT
  type        = bool
  default     = true
}

variable "enable_site_basic_auth" {
  description = <<-EOT
    When true, the MARKETING site CloudFront distribution (the env apex, e.g.
    dev.appointmentturn.com) enforces a developer HTTP Basic Auth gate at the edge
    so the non-prod marketing shell is not publicly reachable. The dashboard/portal
    is intentionally NOT gated — real users must reach it after checkout to onboard,
    and its data is Cognito-protected at the API layer regardless. Leave false for prod.
  EOT
  type        = bool
  default     = false
}

variable "site_basic_auth_user" {
  description = "Username for the staging edge Basic-Auth lock (used only when enable_site_basic_auth = true)."
  type        = string
  default     = "staging"
}

variable "site_basic_auth_password" {
  description = "Password for the staging edge Basic-Auth lock. Supply via TF_VAR_site_basic_auth_password; never commit."
  type        = string
  default     = ""
  sensitive   = true
}
