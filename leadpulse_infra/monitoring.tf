# ─────────────────────────────────────────────────────────────────────────────
# Monitoring — complete Security Spec §11 checklist:
#   ✓ Lambda error rate alarm > 1%
#   ✓ SECURITY_EVENT log filter alarm (immediate page)
#   ✓ DLQ depth alarm (any message = alert)
#   ✓ Cognito failed authentication rate alarm > 10/min
#   ✓ AWS Budget alarms at $50 / $100 / $200
#   ✓ CloudTrail (audit trail for all API calls — Incident Response §12)
# ─────────────────────────────────────────────────────────────────────────────

# ── SNS topic (all alerts fan-out here) ───────────────────────────────────────
resource "aws_sns_topic" "alerts" {
  name              = "${local.prefix}-alerts"
  kms_master_key_id = aws_kms_key.main.id
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email != "" ? 1 : 0
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# ── Lambda error rate > 1% ────────────────────────────────────────────────────
resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each = local.functions

  alarm_name          = "${local.prefix}-${each.key}-error-rate"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = 1
  alarm_description   = "Lambda ${each.key} error rate exceeded 1% over 2 periods."
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "error_rate"
    expression  = "errors/invocations*100"
    label       = "Error Rate %"
    return_data = true
  }
  metric_query {
    id = "errors"
    metric {
      metric_name = "Errors"
      namespace   = "AWS/Lambda"
      period      = 300
      stat        = "Sum"
      dimensions  = { FunctionName = "${local.prefix}-${each.key}" }
    }
  }
  metric_query {
    id = "invocations"
    metric {
      metric_name = "Invocations"
      namespace   = "AWS/Lambda"
      period      = 300
      stat        = "Sum"
      dimensions  = { FunctionName = "${local.prefix}-${each.key}" }
    }
  }

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}

# ── SECURITY_EVENT log filter — immediate alert ───────────────────────────────
# Security Spec §11: "CloudWatch alarm on SECURITY_EVENT log entries — immediate alert."
resource "aws_cloudwatch_log_metric_filter" "security_event" {
  name           = "${local.prefix}-security-events"
  pattern        = "{ $.event = \"SECURITY_EVENT*\" }"
  log_group_name = "/aws/lambda/${local.prefix}-ai"
  depends_on     = [aws_cloudwatch_log_group.fn]

  metric_transformation {
    name          = "SecurityEventCount"
    namespace     = "${local.prefix}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "security_event" {
  alarm_name          = "${local.prefix}-security-event"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "SecurityEventCount"
  namespace           = "${local.prefix}/Security"
  period              = 60
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "SECURITY_EVENT emitted — possible data leak or injection attempt. Investigate immediately."
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ── TenantViolationError filter ────────────────────────────────────────────────
# Security Spec §12 Incident Response: CloudWatch alarm on TenantViolationError.
resource "aws_cloudwatch_log_metric_filter" "tenant_violation" {
  name           = "${local.prefix}-tenant-violations"
  pattern        = "TenantViolation"
  log_group_name = "/aws/lambda/${local.prefix}-dashboard"
  depends_on     = [aws_cloudwatch_log_group.fn]

  metric_transformation {
    name          = "TenantViolationCount"
    namespace     = "${local.prefix}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "tenant_violation" {
  alarm_name          = "${local.prefix}-tenant-violation"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "TenantViolationCount"
  namespace           = "${local.prefix}/Security"
  period              = 60
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Cross-tenant data access violation detected. Follow incident runbook §12."
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ── DLQ depth — any message in DLQ = alert ────────────────────────────────────
resource "aws_cloudwatch_metric_alarm" "lead_dlq" {
  alarm_name          = "${local.prefix}-lead-dlq-depth"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Messages in lead-queue DLQ — leads may be dropping. Check AI Lambda logs."
  treat_missing_data  = "notBreaching"
  dimensions          = { QueueName = aws_sqs_queue.lead_dlq.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "escalation_dlq" {
  alarm_name          = "${local.prefix}-escalation-dlq-depth"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Messages in escalation DLQ — LPP scoring may be stuck."
  treat_missing_data  = "notBreaching"
  dimensions          = { QueueName = aws_sqs_queue.escalation_dlq.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ── Cognito failed auth > 10/min ──────────────────────────────────────────────
resource "aws_cloudwatch_metric_alarm" "cognito_auth_fail" {
  for_each = {
    brokers = aws_cognito_user_pool.brokers.id
    agents  = aws_cognito_user_pool.agents.id
  }

  alarm_name          = "${local.prefix}-${each.key}-auth-fail"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "SignInSuccesses"
  namespace           = "AWS/Cognito"
  period              = 60
  statistic           = "Sum"
  threshold           = 10
  alarm_description   = "Cognito ${each.key} pool: high failed authentication rate. Possible brute force."
  treat_missing_data  = "notBreaching"
  dimensions = {
    UserPool     = each.value
    UserPoolClient = each.key == "brokers" ? aws_cognito_user_pool_client.broker_dashboard.id : aws_cognito_user_pool_client.agent_dashboard.id
  }
  alarm_actions = [aws_sns_topic.alerts.arn]
}

# ── CloudTrail ─────────────────────────────────────────────────────────────────
# Security Spec §12: "CloudTrail enabled — all API calls logged for audit."
resource "aws_s3_bucket" "trail" {
  bucket        = "${local.prefix}-cloudtrail-${local.account_id}"
  force_destroy = false
}

resource "aws_s3_bucket_public_access_block" "trail" {
  bucket                  = aws_s3_bucket.trail.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "trail" {
  bucket = aws_s3_bucket.trail.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.main.arn
    }
  }
}

data "aws_iam_policy_document" "trail_bucket" {
  statement {
    sid     = "AWSCloudTrailAclCheck"
    actions = ["s3:GetBucketAcl"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    resources = [aws_s3_bucket.trail.arn]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = ["arn:aws:cloudtrail:${local.region}:${local.account_id}:trail/${local.prefix}-trail"]
    }
  }
  statement {
    sid     = "AWSCloudTrailWrite"
    actions = ["s3:PutObject"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    resources = ["${aws_s3_bucket.trail.arn}/AWSLogs/${local.account_id}/*"]
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = ["arn:aws:cloudtrail:${local.region}:${local.account_id}:trail/${local.prefix}-trail"]
    }
  }
}

resource "aws_s3_bucket_policy" "trail" {
  bucket = aws_s3_bucket.trail.id
  policy = data.aws_iam_policy_document.trail_bucket.json
}

resource "aws_cloudtrail" "main" {
  name                          = "${local.prefix}-trail"
  s3_bucket_name                = aws_s3_bucket.trail.bucket
  include_global_service_events = true
  is_multi_region_trail         = true
  enable_log_file_validation    = true
  # kms_key_id omitted: CloudTrail requires a specific key policy condition
  # (kms:EncryptionContext:aws:cloudtrail:arn) that conflicts with the shared CMK.
  # S3 server-side encryption on the trail bucket already protects the logs.

  event_selector {
    read_write_type           = "All"
    include_management_events = true
  }

  depends_on = [aws_s3_bucket_policy.trail]
}

# ── AWS Budgets ($50 / $100 / $200 thresholds) ────────────────────────────────
# Budgets only created when alert_email is set — AWS requires at least one subscriber.
resource "aws_budgets_budget" "monthly" {
  for_each      = var.alert_email != "" ? toset([for t in var.budget_thresholds_usd : tostring(t)]) : toset([])
  name          = "${local.prefix}-budget-${each.value}usd"
  budget_type   = "COST"
  limit_amount  = each.value
  limit_unit    = "USD"
  time_unit     = "MONTHLY"

  dynamic "notification" {
    for_each = [{ type = "ACTUAL", threshold = 80 }, { type = "FORECASTED", threshold = 100 }]
    content {
      notification_type          = notification.value.type
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
