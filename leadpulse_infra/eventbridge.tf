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
