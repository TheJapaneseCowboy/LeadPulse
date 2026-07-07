# ─────────────────────────────────────────────────────────────────────────────
# cloudwatch_alarms.tf — SNS alert topic, CloudWatch metric alarms and log metric filters.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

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

# ── Cognito failed auth > 10/min (KAN-63) ────────────────────────────────────
# BUG FIX: the previous alarm counted AWS/Cognito "SignInSuccesses" — it paged
# on healthy login traffic and was blind to brute force. AWS/Cognito has no
# failure metric at all; real failures are CloudTrail cognito-idp events with
# an errorCode. Filter those from the trail log group (cloudtrail.tf, KAN-63).
# Note: one aggregated alarm across both pools (CloudTrail events don't carry
# a per-pool dimension worth splitting on at this volume).
resource "aws_cloudwatch_log_metric_filter" "cognito_auth_fail" {
  name           = "${local.prefix}-cognito-auth-failures"
  log_group_name = aws_cloudwatch_log_group.trail.name
  pattern        = "{ ($.eventSource = \"cognito-idp.amazonaws.com\") && (($.errorCode = \"NotAuthorizedException\") || ($.errorCode = \"UserNotFoundException\") || ($.errorCode = \"TooManyRequestsException\")) }"

  metric_transformation {
    name          = "CognitoAuthFailures"
    namespace     = "${local.prefix}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "cognito_auth_fail" {
  alarm_name          = "${local.prefix}-cognito-auth-fail"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "CognitoAuthFailures"
  namespace           = "${local.prefix}/Security"
  period              = 60
  statistic           = "Sum"
  threshold           = 10
  alarm_description   = "Cognito: >10 failed authentications/min across pools. Possible brute force."
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
