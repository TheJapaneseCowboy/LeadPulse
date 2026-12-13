# ─────────────────────────────────────────────────────────────────────────────
# cloudwatch_alarms.tf — SNS alert topic, CloudWatch metric alarms and log metric filters.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ─────────────────────────────────────────────────────────────────────────────
# Monitoring — complete Security Spec §11 checklist:
#   ✓ Lambda error rate alarm > 1%
#   ✓ SECURITY_EVENT log filter alarm (immediate page)
#   ✓ DLQ depth alarm (any message = alert) — lead, escalation, fub-events
#   ✓ HTTP API 5xx count and p99 integration latency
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

# ── Lambda errors (account-wide) ───────────────────────────────────────────────
# COST (2026-12-12): the former per-function error-RATE alarms (for_each over
# local.functions, 2 metrics each) were 27 alarms × 2 metrics × 2 envs = 108 of
# the 134 billable alarm metrics (~$10.40/mo). Replaced by ONE alarm on the
# undimensioned AWS/Lambda Errors metric.
#   • Undimensioned = the SUM over EVERY Lambda function in this account and
#     region, so both envs' alarms watch the same number. The mail names the env
#     whose alarm fired, not the function: open CloudWatch → Lambda → Errors by
#     FunctionName (viewing metrics is free; only alarms cost).
#   • Threshold is an absolute count (any error in 5 min), not a 1% rate: with
#     near-zero traffic a rate is meaningless and a single error is worth a mail.
resource "aws_cloudwatch_metric_alarm" "lambda_errors_total" {
  alarm_name          = "${local.prefix}-lambda-errors-total"
  alarm_description   = "Any Lambda invocation error in this AWS account/region in the last 5 min (all functions, every env). Find the function under CloudWatch metrics AWS/Lambda Errors by FunctionName."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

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

# ── SMS_DELIVERY_FAILED log filter — carrier did not deliver a text ───────────
# The ingest Lambda's delivery-status webhook (POST /v1/webhook/twilio/status)
# logs event=SMS_DELIVERY_FAILED for every failed/undelivered Twilio callback
# (e.g. 30034 carrier filtering). Any failure in 5 minutes alerts.
resource "aws_cloudwatch_log_metric_filter" "sms_delivery_failed" {
  name           = "${local.prefix}-sms-delivery-failed"
  pattern        = "{ $.event = \"SMS_DELIVERY_FAILED\" }"
  log_group_name = "/aws/lambda/${local.prefix}-ingest"
  depends_on     = [aws_cloudwatch_log_group.fn]

  metric_transformation {
    name          = "SmsDeliveryFailedCount"
    namespace     = "${local.prefix}/Messaging"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "sms_delivery_failed" {
  alarm_name          = "${local.prefix}-sms-delivery-failed"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "SmsDeliveryFailedCount"
  namespace           = "${local.prefix}/Messaging"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  alarm_description   = "A Twilio text was not delivered (failed/undelivered status callback). Check the ingest log for SMS_DELIVERY_FAILED (sid, errorCode)."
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

resource "aws_cloudwatch_metric_alarm" "fub_events_dlq" {
  alarm_name          = "${local.prefix}-fub-events-dlq-depth"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Messages in fub-events DLQ — Follow Up Boss leads are not being enrolled. Check fub_lead_worker logs (token refresh / FUB API)."
  treat_missing_data  = "notBreaching"
  dimensions          = { QueueName = aws_sqs_queue.fub_events_dlq.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# ── API Gateway: 5xx and integration latency (launch hardening) ──────────────
# Every webhook (Twilio, FUB, Stripe) and the dashboard share one HTTP API.
# A 5xx burst here is the earliest signal that a Lambda is failing at the edge
# (cold-start crash, AccessDenied, bad deploy) — the per-function error-rate
# alarms only see invocations that started.
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.prefix}-api-5xx"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "5xx"
  namespace           = "AWS/ApiGateway"
  period              = 300
  statistic           = "Sum"
  threshold           = 3
  alarm_description   = "More than 3 HTTP API 5xx responses in 5 minutes — a webhook or dashboard route is failing at the edge. Check API access logs (integrationErrorMessage) and the target Lambda's log group."
  treat_missing_data  = "notBreaching"
  dimensions          = { ApiId = aws_apigatewayv2_api.main.id, Stage = aws_apigatewayv2_stage.default.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_integration_latency_p99" {
  alarm_name          = "${local.prefix}-api-integration-latency-p99"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "IntegrationLatency"
  namespace           = "AWS/ApiGateway"
  period              = 300
  extended_statistic  = "p99"
  threshold           = 10000
  alarm_description   = "HTTP API p99 integration latency above 10 s for 15 minutes — webhooks are close to Twilio's 15 s timeout (Twilio/FUB will start retrying and duplicating). Check Secrets Manager latency and cold starts."
  treat_missing_data  = "notBreaching"
  dimensions          = { ApiId = aws_apigatewayv2_api.main.id, Stage = aws_apigatewayv2_stage.default.name }
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# ── Cognito failed auth > 10/min (KAN-63) ────────────────────────────────────
# BUG FIX: the previous alarm counted AWS/Cognito "SignInSuccesses" — it paged
# on healthy login traffic and was blind to brute force. AWS/Cognito has no
# failure metric at all; real failures are CloudTrail cognito-idp events with
# an errorCode. Filter those from the trail log group (cloudtrail.tf, KAN-63).
# Note: one aggregated alarm across both pools (CloudTrail events don't carry
# a per-pool dimension worth splitting on at this volume).
# Reads this env's CloudTrail Logs group, so it exists only where the trail does
# (var.enable_cloudtrail). The surviving trail is multi-region and account-wide:
# Cognito failures from EVERY env's pools land in it, so detection is kept.
resource "aws_cloudwatch_log_metric_filter" "cognito_auth_fail" {
  count          = var.enable_cloudtrail ? 1 : 0
  name           = "${local.prefix}-cognito-auth-failures"
  log_group_name = aws_cloudwatch_log_group.trail[0].name
  pattern        = "{ ($.eventSource = \"cognito-idp.amazonaws.com\") && (($.errorCode = \"NotAuthorizedException\") || ($.errorCode = \"UserNotFoundException\") || ($.errorCode = \"TooManyRequestsException\")) }"

  metric_transformation {
    name          = "CognitoAuthFailures"
    namespace     = "${local.prefix}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "cognito_auth_fail" {
  count               = var.enable_cloudtrail ? 1 : 0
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

moved {
  from = aws_cloudwatch_log_metric_filter.cognito_auth_fail
  to   = aws_cloudwatch_log_metric_filter.cognito_auth_fail[0]
}
moved {
  from = aws_cloudwatch_metric_alarm.cognito_auth_fail
  to   = aws_cloudwatch_metric_alarm.cognito_auth_fail[0]
}
