# =============================================================================
# cognito_login.tf — Managed Login (v2) for the BROKER pool:
#   - Custom domain auth.appointmentturn.com (passkey RP ID requirement)
#   - Google federated identity provider
#   - Route 53 alias to the Cognito-managed CloudFront distribution
#   - Pre-sign-up linking Lambda IAM + invoke permission
#
# Scope: BROKER pool only. Agent login is a later, separate domain/client.
# Additive file — does not redefine any resource in cognito.tf.
# =============================================================================

# ── Custom domain (Managed Login v2) ─────────────────────────────────────────
# Prereq satisfied: apex appointmentturn.com already resolves (CloudFront alias),
# which Cognito requires before it will create a custom auth subdomain.
resource "aws_cognito_user_pool_domain" "auth" {
  domain                = local.auth_host # prod: auth.appointmentturn.com ; staging: auth.staging.appointmentturn.com
  user_pool_id          = aws_cognito_user_pool.brokers.id
  certificate_arn       = aws_acm_certificate_validation.auth.certificate_arn
  managed_login_version = 2 # 2 = new Managed Login (passkeys, branding)

  depends_on = [aws_acm_certificate_validation.auth]
}

# ── Managed Login branding (REQUIRED for managed_login_version = 2) ───────────
# Without a published branding style per app client, the hosted login page shows
# "Login pages unavailable. Please contact an administrator."
#
# NOTE: not managed in Terraform — the pinned aws provider in this workspace does
# not expose aws_cognito_managed_login_branding. Create it once per non-prod pool
# with Cognito's default style via the CLI (see runbook), e.g.:
#   aws cognito-idp create-managed-login-branding \
#     --user-pool-id <broker_pool_id> --client-id <broker_client_id> \
#     --use-cognito-provided-values --region us-east-1
# prod's branding is managed out-of-band (console).



# Route 53 A-alias → the CloudFront distribution Cognito provisions for the domain.
# Z2FDTNDATAQYW2 is CloudFront's fixed global hosted-zone ID (constant, not ours).
resource "aws_route53_record" "auth" {
  zone_id = local.zone_id
  name    = local.auth_host
  type    = "A"

  alias {
    name                   = aws_cognito_user_pool_domain.auth.cloudfront_distribution
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

# ── Google federated identity provider (broker pool) ─────────────────────────
# Credentials supplied via TF_VAR_google_client_id / TF_VAR_google_client_secret
# (sensitive vars — never committed). They land in TF state like every resource
# attribute, so ensure remote state is an encrypted (SSE) S3 backend.
resource "aws_cognito_identity_provider" "google" {
  user_pool_id  = aws_cognito_user_pool.brokers.id
  provider_name = "Google"
  provider_type = "Google"

  provider_details = {
    client_id        = local.google_oauth.client_id
    client_secret    = local.google_oauth.client_secret
    authorize_scopes = "openid email profile"
  }

  # Google "sub" → Cognito username; Google email → Cognito email.
  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    username       = "sub"
  }

  # NOTE: an earlier `ignore_changes = [provider_details]` lifecycle block here
  # silently decoupled this resource from the leadpulse[/env]/google/oauth
  # secret — credential rotations updated the secret but NEVER reached Cognito
  # (2026-08-05 dev incident). The secret is the source of truth; Terraform must
  # converge on it. Do not re-add ignore_changes.
}

# ── Pre-sign-up linking Lambda: IAM ──────────────────────────────────────────
# Prevents duplicate identities: when a broker who was admin-created at checkout
# later signs in with Google, this trigger links the Google identity to the
# existing native user instead of erroring with "user already exists".
resource "aws_iam_role" "presignup_link" {
  name               = "${local.prefix}-presignup-link"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "presignup_link" {
  name = "${local.prefix}-presignup-link-policy"
  role = aws_iam_role.presignup_link.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Logs"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "arn:aws:logs:${var.aws_region}:*:log-group:/aws/lambda/${local.prefix}-presignup_link:*"
      },
      {
        Sid    = "CognitoLink"
        Effect = "Allow"
        Action = [
          "cognito-idp:ListUsers",
          "cognito-idp:AdminLinkProviderForUser"
        ]
        Resource = aws_cognito_user_pool.brokers.arn
      }
    ]
  })
}

# Allow Cognito (broker pool) to invoke the pre-sign-up trigger.
resource "aws_lambda_permission" "cognito_presignup_brokers" {
  statement_id  = "AllowCognitoBrokersPreSignUp"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["presignup_link"].function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.brokers.arn
}

# ── Outputs you'll need for Secrets Manager (authorizer) + the frontend ──────
output "broker_pool_id" {
  value = aws_cognito_user_pool.brokers.id
}

output "broker_client_id" {
  value = aws_cognito_user_pool_client.broker_dashboard.id
}

output "broker_issuer" {
  value = "https://cognito-idp.${var.aws_region}.amazonaws.com/${aws_cognito_user_pool.brokers.id}"
}

output "managed_login_url" {
  description = "Base authorize URL for the broker dashboard (env-correct)."
  value       = "https://${local.auth_host}/oauth2/authorize?client_id=${aws_cognito_user_pool_client.broker_dashboard.id}&response_type=code&scope=openid+email+profile&redirect_uri=${local.dashboard_url}"
}
