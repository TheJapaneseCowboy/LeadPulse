# ─────────────────────────────────────────────────────────────────────────────
# EventBridge Scheduler — two rules:
#
#   nurture-sweep:  runs every hour, triggers Nurture Lambda to sweep
#                   due messages and advance drip sequences (Master Doc §13).
#
#   lpp-decay:      every Monday 00:00 UTC, triggers Routing Lambda to apply
#                   the weekly score decay rule (Master Doc §8):
#                   score drifts toward 5.0 by 5% of the gap per week.
#
# Security Spec §10: 14M free events/month — no cost at this scale.
# ─────────────────────────────────────────────────────────────────────────────

# ── Nurture sweep ─────────────────────────────────────────────────────────────
resource "aws_cloudwatch_event_rule" "nurture" {
  name                = "${local.prefix}-nurture-sweep"
  description         = "Hourly sweep of nurture drip sequences for all tenants."
  schedule_expression = var.nurture_schedule
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "nurture" {
  rule      = aws_cloudwatch_event_rule.nurture.name
  target_id = "nurture-lambda"
  arn       = aws_lambda_function.fn["nurture"].arn
}

resource "aws_lambda_permission" "eb_nurture" {
  statement_id  = "AllowEventBridgeNurture"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["nurture"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.nurture.arn
}

# ── LPP score decay (weekly Monday 00:00 UTC) ─────────────────────────────────
resource "aws_cloudwatch_event_rule" "lpp_decay" {
  name                = "${local.prefix}-lpp-decay"
  description         = "Weekly LPP score decay: scores drift toward 5.0 by 5% of the gap."
  schedule_expression = var.lpp_decay_schedule
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "lpp_decay" {
  rule      = aws_cloudwatch_event_rule.lpp_decay.name
  target_id = "routing-lambda-decay"
  arn       = aws_lambda_function.fn["routing"].arn
  input     = jsonencode({ action = "lpp_decay" })
}

resource "aws_lambda_permission" "eb_lpp_decay" {
  statement_id  = "AllowEventBridgeLPPDecay"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["routing"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.lpp_decay.arn
}

# ── Outbox flush (KAN-15: deliver quiet-hours-deferred AI messages) ───────────
resource "aws_cloudwatch_event_rule" "outbox_flush" {
  name                = "${local.prefix}-outbox-flush"
  description         = "Every 10 min: send AI messages deferred out of quiet hours, once due (~08:05 local)."
  schedule_expression = "rate(10 minutes)"
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "outbox_flush" {
  rule      = aws_cloudwatch_event_rule.outbox_flush.name
  target_id = "outbox-flush-lambda"
  arn       = aws_lambda_function.fn["outbox_flush"].arn
}

resource "aws_lambda_permission" "eb_outbox_flush" {
  statement_id  = "AllowEventBridgeOutboxFlush"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["outbox_flush"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.outbox_flush.arn
}

# ── Monthly Twilio number release (1st of month, 09:00 UTC) ──────────────────
# Canceled/unpaid tenants past the grace window (trial + GRACE_BUFFER_DAYS) lose their number back to
# Twilio's pool ($1.15/mo each otherwise, forever — incl. unconverted trials).
# Decision logic: lambda_src/billing_cleanup/number_release.mjs (pure, tested).
resource "aws_cloudwatch_event_rule" "number_release" {
  name                = "${local.prefix}-number-release-sweep"
  description         = "Monthly release of Twilio numbers held by dead subscriptions past grace"
  schedule_expression = "cron(0 9 1 * ? *)"
}

resource "aws_cloudwatch_event_target" "number_release" {
  rule      = aws_cloudwatch_event_rule.number_release.name
  target_id = "billing-cleanup-lambda-number-release"
  arn       = aws_lambda_function.fn["billing_cleanup"].arn
}

resource "aws_lambda_permission" "eb_number_release" {
  statement_id  = "AllowEventBridgeNumberRelease"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["billing_cleanup"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.number_release.arn
}

# ── A2P 10DLC registration poller (every 15 min) ──────────────────────────────
# Invokes the dashboard Lambda with {action:"registration_poll"}: for every
# tenant whose registration is in review it fetches the Trust Hub / TCR status
# and advances the chain (profile → brand → campaign → number live) or records
# the registry's rejection reason. Decisions: lambda_src/dashboard/registration.mjs.
resource "aws_cloudwatch_event_rule" "registration_poll" {
  name                = "${local.prefix}-registration-poll"
  description         = "Every 15 min: advance in-review A2P 10DLC registrations against Twilio Trust Hub."
  schedule_expression = "rate(15 minutes)"
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "registration_poll" {
  rule      = aws_cloudwatch_event_rule.registration_poll.name
  target_id = "dashboard-lambda-registration-poll"
  arn       = aws_lambda_function.fn["dashboard"].arn
  input     = jsonencode({ action = "registration_poll" })
}

resource "aws_lambda_permission" "eb_registration_poll" {
  statement_id  = "AllowEventBridgeRegistrationPoll"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["dashboard"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.registration_poll.arn
}
