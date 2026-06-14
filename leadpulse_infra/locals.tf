data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  prefix     = "${var.project}-${var.environment}"
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.name

  # All Lambda execution roles that need access to the Twilio secret.
  twilio_consumer_roles = [
    aws_iam_role.ai.arn,
    aws_iam_role.routing.arn,
    aws_iam_role.escalation.arn,
    aws_iam_role.nurture.arn,
  ]

  # Toggle SES only when a domain is provided AND this env owns shared DNS/SES.
  # The SES domain identity is account-global, so only the shared-DNS owner (prod)
  # may create it — this prevents staging from colliding on the same identity.
  ses_enabled = var.ses_domain != "" && var.manage_shared_dns

  # Cognito JWKS issuer URLs used by the Lambda authorizer.
  broker_issuer = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.brokers.id}"
  agent_issuer  = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.agents.id}"
}
