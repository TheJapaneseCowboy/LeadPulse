# ─────────────────────────────────────────────────────────────────────────────
# Secrets Manager — complete secret inventory per Security Spec §8.
# Law 3: Zero secrets in Lambda environment variables — all fetched at cold start.
# Terraform creates the containers only. Fill real values with the AWS CLI
# AFTER apply (see TUTORIAL.md §5) so no secret ever touches your repo or state.
# All secrets encrypted with the CMK.
# ─────────────────────────────────────────────────────────────────────────────

locals {
  secret_defaults = {
    kms_key_id           = aws_kms_key.main.arn
    recovery_window_days = 30
  }

  # Separate secrets per environment. The canonical (prod) env keeps its EXISTING
  # fixed names (e.g. leadpulse/twilio/main) so prod is zero-diff; every other env
  # gets an env-scoped namespace (e.g. leadpulse/dev/twilio/main) so it holds its
  # OWN values and can't collide with prod.
  secret_ns = local.is_canonical ? "leadpulse" : "leadpulse/${var.environment}"
}

# ── Twilio ────────────────────────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "twilio" {
  name        = "${local.secret_ns}/twilio/main"
  description = "Twilio creds. Keys MUST match the code: accountSid, authToken (inbound sig validation), apiKeySid + apiKeySecret (outbound send via scoped API key)."
  kms_key_id  = aws_kms_key.main.arn
}

# A2P 10DLC registration (dashboard/registration.mjs) reads MORE keys from this
# same env-scoped secret, so a separate prod Twilio account later is only a
# different secret value: primary_profile_sid (REQUIRED: our ISV primary customer
# profile, BU…, created once in the console), notification_email (status mails
# from Twilio; must be ours), messaging_service_sid (shared service numbers are
# parked on until their own campaign is verified), and optional overrides
# secondary_profile_policy_sid, a2p_policy_sid, a2p_company_type,
# campaign_usecase, ai_display_name, registration_mock ("true" = Twilio mock
# brands/campaigns, dev only, no TCR fees).
# NOTE: key NAMES here are the contract the Lambdas read (ai/routing/escalation/
# nurture/stripe_webhook use accountSid/apiKeySid/apiKeySecret; ingest inbound uses
# authToken). ignore_changes means this seed only applies at CREATE — fill real
# values post-apply with: aws secretsmanager put-secret-value (see Twilio runbook).
resource "aws_secretsmanager_secret_version" "twilio" {
  secret_id     = aws_secretsmanager_secret.twilio.id
  secret_string = jsonencode({ accountSid = "REPLACE_ME", authToken = "REPLACE_ME", apiKeySid = "REPLACE_ME", apiKeySecret = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── Google Calendar OAuth app (KAN-17) ────────────────────────────────────────
# Seeded with REPLACE_ME; fill real client_id/client_secret post-apply with
# `aws secretsmanager put-secret-value`. ignore_changes keeps the seed CREATE-only.
resource "aws_secretsmanager_secret" "cal_google" {
  name        = "${local.secret_ns}/calendar/google"
  description = "Google Calendar OAuth app: client_id + client_secret."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "cal_google" {
  secret_id     = aws_secretsmanager_secret.cal_google.id
  secret_string = jsonencode({ client_id = "REPLACE_ME", client_secret = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── Anthropic ─────────────────────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "anthropic" {
  name        = "${local.secret_ns}/anthropic/main"
  description = "Anthropic API key. Accessible by AI Lambda only."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "anthropic" {
  secret_id     = aws_secretsmanager_secret.anthropic.id
  secret_string = jsonencode({ api_key = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── Stripe ────────────────────────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "stripe" {
  name        = "${local.secret_ns}/stripe/main"
  description = "Stripe secret key and webhook signing secret."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "stripe" {
  secret_id     = aws_secretsmanager_secret.stripe.id
  secret_string = jsonencode({ secret_key = "REPLACE_ME", webhook_signing_secret = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── CRM — Follow Up Boss ──────────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "crm_fub" {
  name        = "${local.secret_ns}/crm/followupboss"
  description = "Follow Up Boss API key and OAuth client secret."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "crm_fub" {
  secret_id     = aws_secretsmanager_secret.crm_fub.id
  secret_string = jsonencode({ api_key = "REPLACE_ME", oauth_client_secret = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── CRM — Sierra Interactive ──────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "crm_sierra" {
  name        = "${local.secret_ns}/crm/sierra"
  description = "Sierra Interactive API key and webhook secret."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "crm_sierra" {
  secret_id     = aws_secretsmanager_secret.crm_sierra.id
  secret_string = jsonencode({ api_key = "REPLACE_ME", webhook_secret = "REPLACE_ME" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── JWT claim-token signing key ───────────────────────────────────────────────
# Signs the tap-to-claim link tokens sent to agents (Master Doc §8 LPP system).
# Used by Routing Lambda (sign) and Escalation Lambda (verify).
resource "aws_secretsmanager_secret" "jwt_signing" {
  name        = "${local.secret_ns}/jwt/signing"
  description = "HMAC secret for signing agent claim-link JWTs (3-minute expiry)."
  kms_key_id  = aws_kms_key.main.arn
}

resource "aws_secretsmanager_secret_version" "jwt_signing" {
  secret_id     = aws_secretsmanager_secret.jwt_signing.id
  secret_string = jsonencode({ private_key = "REPLACE_ME_WITH_256_BIT_RANDOM" })
  lifecycle { ignore_changes = [secret_string] }
}

# ── Cognito pool IDs (non-secret, but stored here for consistent access) ──────
resource "aws_secretsmanager_secret" "cognito" {
  name        = "${local.secret_ns}/cognito/main"
  description = "Cognito user pool IDs and client IDs for the Lambda authorizer."
  kms_key_id  = aws_kms_key.main.arn
}

# Populated by outputs post-apply — the authorizer Lambda reads this at cold start.
resource "aws_secretsmanager_secret_version" "cognito" {
  secret_id = aws_secretsmanager_secret.cognito.id
  secret_string = jsonencode({
    broker_pool_id   = aws_cognito_user_pool.brokers.id
    broker_client_id = aws_cognito_user_pool_client.broker_dashboard.id
    broker_issuer    = local.broker_issuer
    agent_pool_id    = aws_cognito_user_pool.agents.id
    agent_client_id  = aws_cognito_user_pool_client.agent_dashboard.id
    agent_issuer     = local.agent_issuer
  })
  # Terraform auto-updates this when pool IDs change (IDs are not secrets).
}

# NOTE: Per-team webhook secrets (leadpulse/webhook/<teamId>) are created at
# tenant onboarding time, not by Terraform. The ingest IAM role is granted
# GetSecretValue on the wildcard ARN pattern leadpulse/webhook/* below.
