# ─────────────────────────────────────────────────────────────────────────────
# Outputs — copy these into your .env, Twilio webhook config, and Stripe config.
# ─────────────────────────────────────────────────────────────────────────────

output "api_endpoint" {
  description = "Base URL for the LeadPulse HTTP API."
  value       = aws_apigatewayv2_stage.default.invoke_url
}

output "webhook_url_format" {
  description = "Webhook URL template for lead sources. Replace {TEAM_ID} with the actual team_id."
  value       = "${aws_apigatewayv2_stage.default.invoke_url}/v1/webhook/ingest/{TEAM_ID}"
}

output "twilio_inbound_webhook" {
  description = "Set this as the webhook URL in Twilio for inbound SMS replies from leads."
  value       = "${aws_apigatewayv2_stage.default.invoke_url}/v1/webhook/twilio"
}

output "stripe_webhook_url" {
  description = "Add this endpoint in your Stripe dashboard under Webhooks."
  value       = "${aws_apigatewayv2_stage.default.invoke_url}/v1/webhook/stripe"
}

# ── Cognito ────────────────────────────────────────────────────────────────────
output "broker_user_pool_id" {
  description = "Cognito broker pool ID — use when creating broker accounts with aws cognito-idp admin-create-user."
  value       = aws_cognito_user_pool.brokers.id
}

output "broker_user_pool_client_id" {
  description = "Cognito broker app client ID — configure in your broker dashboard UI."
  value       = aws_cognito_user_pool_client.broker_dashboard.id
}

output "agent_user_pool_id" {
  description = "Cognito agent pool ID."
  value       = aws_cognito_user_pool.agents.id
}

output "agent_user_pool_client_id" {
  description = "Cognito agent app client ID."
  value       = aws_cognito_user_pool_client.agent_dashboard.id
}

output "broker_issuer_url" {
  description = "JWT issuer URL for the broker Cognito pool."
  value       = local.broker_issuer
}

output "agent_issuer_url" {
  description = "JWT issuer URL for the agent Cognito pool."
  value       = local.agent_issuer
}

# ── DynamoDB ──────────────────────────────────────────────────────────────────
output "dynamodb_table_name" {
  description = "Single DynamoDB table name — set this as TABLE_NAME in Lambda env if overriding."
  value       = aws_dynamodb_table.main.name
}

output "dynamodb_table_arn" {
  description = "DynamoDB table ARN — referenced in IAM policy resources."
  value       = aws_dynamodb_table.main.arn
}

# ── SQS ───────────────────────────────────────────────────────────────────────
output "lead_queue_url" {
  description = "Lead processing queue URL."
  value       = aws_sqs_queue.lead_queue.url
}

output "escalation_queue_url" {
  description = "Escalation (3-min timer) queue URL."
  value       = aws_sqs_queue.escalation_queue.url
}

# ── KMS ───────────────────────────────────────────────────────────────────────
output "kms_key_arn" {
  description = "CMK ARN — used for manual secret rotation and DynamoDB backup restores."
  value       = aws_kms_key.main.arn
}

output "kms_key_alias" {
  description = "CMK alias."
  value       = aws_kms_alias.main.name
}

## ── Dashboard hosting ─────────────────────────────────────────────────────────
#output "dashboard_bucket" {
#  description = "S3 bucket for React dashboard build artifacts. Run: aws s3 sync ./dist s3://<bucket>."
#  value       = var.enable_dashboard_hosting ? aws_s3_bucket.dashboard[0].bucket : "disabled"
#}

#output "dashboard_url" {
#  description = "CloudFront URL for the broker/agent dashboard."
#  value       = var.enable_dashboard_hosting ? "https://${aws_cloudfront_distribution.dashboard[0].domain_name}" : "disabled"
#}

# ── SES DKIM records ──────────────────────────────────────────────────────────
output "ses_dkim_cnames" {
  description = "Add these CNAME records to your DNS to verify SES domain and enable DKIM signing."
  value       = local.ses_enabled ? [
    for token in aws_ses_domain_dkim.main[0].dkim_tokens :
    "${token}._domainkey.${var.ses_domain} → ${token}.dkim.amazonses.com"
  ] : []
}

# ── Secrets (ARNs only — never outputs values) ────────────────────────────────
output "secret_arns" {
  description = "Secrets Manager ARNs. Use 'aws secretsmanager put-secret-value' to set real values."
  value = {
    twilio     = aws_secretsmanager_secret.twilio.arn
    anthropic  = aws_secretsmanager_secret.anthropic.arn
    stripe     = aws_secretsmanager_secret.stripe.arn
    crm_fub    = aws_secretsmanager_secret.crm_fub.arn
    crm_sierra = aws_secretsmanager_secret.crm_sierra.arn
    jwt        = aws_secretsmanager_secret.jwt_signing.arn
  }
}

# ── Tenant IAM ────────────────────────────────────────────────────────────────
output "tenant_data_role_arn" {
  description = "ARN of the tenant-scoped DynamoDB role assumed by the dashboard Lambda."
  value       = aws_iam_role.tenant_data.arn
}

# ── CloudTrail ────────────────────────────────────────────────────────────────
output "cloudtrail_bucket" {
  description = "S3 bucket storing CloudTrail audit logs."
  value       = aws_s3_bucket.trail.bucket
}

output "alerts_sns_arn" {
  description = "SNS topic ARN for all operational and security alerts."
  value       = aws_sns_topic.alerts.arn
}
