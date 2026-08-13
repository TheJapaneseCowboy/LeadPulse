# ─────────────────────────────────────────────────────────────────────────────
# Cognito — TWO user pools per Security Spec §4.
# Separation means a compromised agent token cannot attempt broker routes at all.
# Both pools share the same pre-token Lambda so tenant_id + role are injected
# into EVERY access token before any API call.
# ─────────────────────────────────────────────────────────────────────────────

# ── Shared password policy (applied to both pools) ────────────────────────────
locals {
  password_policy = {
    minimum_length    = 12
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = false
  }
}

# ══════════════════════════════════════════════════════════════════════════════
# BROKER POOL
# ══════════════════════════════════════════════════════════════════════════════
resource "aws_cognito_user_pool" "brokers" {
  name           = "${local.prefix}-brokers"
  user_pool_tier = var.cognito_user_pool_tier

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  password_policy {
    minimum_length    = local.password_policy.minimum_length
    require_lowercase = local.password_policy.require_lowercase
    require_uppercase = local.password_policy.require_uppercase
    require_numbers   = local.password_policy.require_numbers
    require_symbols   = local.password_policy.require_symbols
  }

  # Passkeys (WEB_AUTHN) require choice-based sign-in + at least one other factor.
  sign_in_policy {
    allowed_first_auth_factors = ["PASSWORD", "WEB_AUTHN", "EMAIL_OTP"]
  }

  web_authn_configuration {
    relying_party_id  = local.auth_host # prod: auth.appointmentturn.com ; staging: auth.staging.appointmentturn.com
    user_verification = "preferred"
  }

  # Immutable: set once at user creation, never changeable by the user.
  schema {
    name                     = "team_id"
    attribute_data_type      = "String"
    mutable                  = false
    developer_only_attribute = false
    string_attribute_constraints {
      min_length = 1
      max_length = 128
    }
  }

  schema {
    name                     = "role"
    attribute_data_type      = "String"
    mutable                  = false
    developer_only_attribute = false
    string_attribute_constraints {
      min_length = 1
      max_length = 32
    }
  }

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  user_pool_add_ons {
    advanced_security_mode = var.cognito_advanced_security_mode
  }

  # V2_0 trigger: injects tenant_id + role into the access token.
  # Requires ESSENTIALS or PLUS tier.
  lambda_config {
    pre_sign_up = aws_lambda_function.fn["presignup_link"].arn
    pre_token_generation_config {
      lambda_arn     = aws_lambda_function.fn["pretoken"].arn
      lambda_version = "V2_0"
    }
  }

  #E-MAIL OTP Verification
  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
    email_subject        = "Your AppointmentTurn verification code"
    email_message        = "Your AppointmentTurn code is {####}. It expires shortly. If you didn't request this, you can ignore this email."
  }

  # prod sends via the verified SES domain identity (DEVELOPER mode); the ARN is
  # now derived from account/region/domain — for prod it resolves to the exact
  # original literal (zero-diff). staging uses Cognito's default email sender
  # (COGNITO) so it needs no SES identity or sending-authorization policy.
  email_configuration {
    # COGNITO_DEFAULT everywhere: SES production access was denied, so the
    # DEVELOPER/SES path would silently drop password-reset emails to any
    # unverified customer address. Cognito's built-in sender (50/day) covers
    # MVP. Revisit if/when SES production access is granted.
    email_sending_account = "COGNITO_DEFAULT"
  }
}

resource "aws_cognito_user_pool_client" "broker_dashboard" {
  name         = "${local.prefix}-broker-dashboard"
  user_pool_id = aws_cognito_user_pool.brokers.id

  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["email", "openid", "profile"]
  supported_identity_providers         = ["COGNITO", "Google"]

  # Short token TTL limits blast radius of a stolen token.
  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 30
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  callback_urls = var.broker_callback_urls
  logout_urls   = var.broker_callback_urls

  depends_on = [aws_cognito_identity_provider.google]
  # ALLOW_ADMIN_USER_PASSWORD_AUTH lets the onboarding Lambda auto-login the user
  # server-side (AdminInitiateAuth) right after they set their password. It is an
  # admin/IAM-gated flow — not exposed to browsers.
  explicit_auth_flows = ["ALLOW_USER_AUTH", "ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_ADMIN_USER_PASSWORD_AUTH"]

  # Brokers may read their team_id; they cannot write it.
  read_attributes  = ["email", "custom:team_id", "custom:role"]
  write_attributes = ["email"]
}

# Cognito must be allowed to invoke the pre-token Lambda.
resource "aws_lambda_permission" "cognito_pretoken_brokers" {
  statement_id  = "AllowCognitoBrokersInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["pretoken"].function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.brokers.arn
}

# ══════════════════════════════════════════════════════════════════════════════
# AGENT POOL
# ══════════════════════════════════════════════════════════════════════════════
resource "aws_cognito_user_pool" "agents" {
  name           = "${local.prefix}-agents"
  user_pool_tier = var.cognito_user_pool_tier

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  password_policy {
    minimum_length    = local.password_policy.minimum_length
    require_lowercase = local.password_policy.require_lowercase
    require_uppercase = local.password_policy.require_uppercase
    require_numbers   = local.password_policy.require_numbers
    require_symbols   = local.password_policy.require_symbols
  }

  schema {
    name                     = "team_id"
    attribute_data_type      = "String"
    mutable                  = false
    developer_only_attribute = false
    string_attribute_constraints {
      min_length = 1
      max_length = 128
    }
  }

  schema {
    name                     = "role"
    attribute_data_type      = "String"
    mutable                  = false
    developer_only_attribute = false
    string_attribute_constraints {
      min_length = 1
      max_length = 32
    }
  }

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  user_pool_add_ons {
    advanced_security_mode = var.cognito_advanced_security_mode
  }

  lambda_config {
    pre_token_generation_config {
      lambda_arn     = aws_lambda_function.fn["pretoken"].arn
      lambda_version = "V2_0"
    }
  }
}

resource "aws_cognito_user_pool_client" "agent_dashboard" {
  name         = "${local.prefix}-agent-dashboard"
  user_pool_id = aws_cognito_user_pool.agents.id

  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["email", "openid", "profile"]
  supported_identity_providers         = ["COGNITO"]

  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 30
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  callback_urls = var.agent_callback_urls
  logout_urls   = var.agent_callback_urls

  explicit_auth_flows = ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  read_attributes  = ["email", "custom:team_id", "custom:role"]
  write_attributes = ["email"]
}

resource "aws_lambda_permission" "cognito_pretoken_agents" {
  statement_id  = "AllowCognitoAgentsInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["pretoken"].function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.agents.arn
}

data "aws_secretsmanager_secret_version" "google_oauth" {
  secret_id = "${local.secret_ns}/google/oauth" # leadpulse[/dev]/google/oauth
}
locals {
  google_oauth = jsondecode(data.aws_secretsmanager_secret_version.google_oauth.secret_string)
}