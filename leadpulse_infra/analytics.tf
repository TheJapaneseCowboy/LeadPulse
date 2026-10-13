# ─────────────────────────────────────────────────────────────────────────────
# analytics.tf — GA4 sales intelligence (server side, Measurement Protocol).
#
# The GA4 secret (${local.secret_ns}/ga4/main: { measurement_id, api_secret })
# is created by hand in Secrets Manager, like the other provider secrets; the
# api_secret is minted in GA4 Admin → Data streams → Measurement Protocol API
# secrets. Lambdas read it at cold start; a missing secret only means events
# are skipped (GA4_EVENT_SKIPPED not_configured) — never a customer error.
#
# Emitters: stripe_webhook (purchase, account_access_ready), onboarding
# (sign_up), dashboard (onboarding steps, registration, texting_activated),
# fub_oauth_callback (fub_connected), checkout (checkout_error).
# ─────────────────────────────────────────────────────────────────────────────

locals {
  ga4_secret_arn = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:${local.secret_ns}/ga4/main-*"
  ga4_emitters = {
    stripe_webhook     = aws_iam_role.stripe_webhook.id
    onboarding         = aws_iam_role.onboarding.id
    dashboard          = aws_iam_role.dashboard.id
    fub_oauth_callback = aws_iam_role.fub_oauth_callback.id
    checkout           = aws_iam_role.checkout.id
  }
}

resource "aws_iam_role_policy" "ga4_secret" {
  for_each = local.ga4_emitters
  name     = "${local.prefix}-${each.key}-ga4-secret"
  role     = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "ReadGa4Secret"
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = local.ga4_secret_arn
    }]
  })
}

# Measurement health (spec F07 / report E): eligible vs sent vs skipped vs
# failed, per emitter, from the structured log lines emitAnalytics writes.
locals {
  ga4_outcomes = { sent = "GA4_EVENT_SENT", skipped = "GA4_EVENT_SKIPPED", duplicate = "GA4_EVENT_DUPLICATE", failed = "GA4_EVENT_FAILED" }
  ga4_filters  = { for pair in setproduct(keys(local.ga4_emitters), keys(local.ga4_outcomes)) : "${pair[0]}-${pair[1]}" => { fn = pair[0], outcome = pair[1] } }
}

resource "aws_cloudwatch_log_metric_filter" "ga4" {
  for_each       = local.ga4_filters
  name           = "${local.prefix}-ga4-${each.key}"
  log_group_name = "/aws/lambda/${local.prefix}-${each.value.fn}"
  pattern        = "{ $.event = \"${local.ga4_outcomes[each.value.outcome]}\" }"
  # Every emitter's filter publishes to the SAME metric (CloudWatch sums them),
  # so one alarm covers all five. default_value and dimensions are mutually
  # exclusive on metric filters; the per-event breakdown (ga4_event field) is
  # a Logs Insights query, not a dimension.
  metric_transformation {
    name          = "Ga4Event${title(each.value.outcome)}"
    namespace     = "${local.prefix}/Analytics"
    value         = "1"
    default_value = "0"
  }
  depends_on = [aws_cloudwatch_log_group.fn]
}

# A sustained failure to reach GA4 is a measurement gap worth knowing about,
# not an outage: one alarm, low priority, same alerts topic.
resource "aws_cloudwatch_metric_alarm" "ga4_dispatch_failed" {
  alarm_name          = "${local.prefix}-ga4-dispatch-failed"
  alarm_description   = "GA4 Measurement Protocol sends failing (10+ in 15 min). Sales reports are under-counting; check the ga4 secret and the GA4_EVENT_FAILED log lines."
  namespace           = "${local.prefix}/Analytics"
  metric_name         = "Ga4EventFailed"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
