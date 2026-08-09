# ─────────────────────────────────────────────────────────────────────────────
# SES — email domain identity. Skipped if ses_domain variable is left empty.
# After apply, add the DKIM CNAME records printed in outputs to your DNS.
# Master Doc §14: SES for $0.10/1,000 emails; first 62k free.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_ses_domain_identity" "main" {
  count  = local.ses_enabled ? 1 : 0
  domain = var.ses_domain
}

resource "aws_ses_domain_dkim" "main" {
  count  = local.ses_enabled ? 1 : 0
  domain = aws_ses_domain_identity.main[0].domain
}

# SES configuration set — enables event publishing to CloudWatch.
resource "aws_ses_configuration_set" "main" {
  count = local.ses_enabled ? 1 : 0
  name  = "${local.prefix}-ses"
}

resource "aws_ses_event_destination" "cloudwatch" {
  count                  = local.ses_enabled ? 1 : 0
  name                   = "${local.prefix}-ses-cw"
  configuration_set_name = aws_ses_configuration_set.main[0].name
  enabled                = true
  matching_types         = ["bounce", "complaint", "delivery"]

  cloudwatch_destination {
    default_value  = "0"
    dimension_name = "MessageTag"
    value_source   = "messageTag"
  }
}

# ─────────────────────────────────────────────────────────────────────────────
# KAN-74: bounce/complaint suppression pipeline.
# SES best practice: a hard-bounced address must never be mailed again, and a
# complainer ("Mark as spam") must stop receiving mail. Config-set events fan
# out to SNS; the ses_events lambda writes permanent SYS#SUPPRESS#<email>
# records that every sender checks before SendEmail. This is the "how do you
# handle bounces and complaints" answer in the production-access request.
# ─────────────────────────────────────────────────────────────────────────────
resource "aws_sns_topic" "ses_events" {
  count = local.ses_enabled ? 1 : 0
  name  = "${local.prefix}-ses-events"
}

resource "aws_ses_event_destination" "sns" {
  count                  = local.ses_enabled ? 1 : 0
  name                   = "${local.prefix}-ses-sns"
  configuration_set_name = aws_ses_configuration_set.main[0].name
  enabled                = true
  matching_types         = ["bounce", "complaint"]

  sns_destination {
    topic_arn = aws_sns_topic.ses_events[0].arn
  }
}

resource "aws_sns_topic_subscription" "ses_events_lambda" {
  count     = local.ses_enabled ? 1 : 0
  topic_arn = aws_sns_topic.ses_events[0].arn
  protocol  = "lambda"
  endpoint  = aws_lambda_function.fn["ses_events"].arn
}

resource "aws_lambda_permission" "sns_ses_events" {
  count         = local.ses_enabled ? 1 : 0
  statement_id  = "AllowSNSSesEvents"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["ses_events"].function_name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.ses_events[0].arn
}
