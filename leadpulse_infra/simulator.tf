# ═══════════════════════════════════════════════════════════════════════════════
#  simulator.tf — DEV-ONLY simulator (pilot build, week 2)
#
#  Every resource here is count-gated by var.simulator_enabled. prod and staging
#  set it false → zero resources and zero plan diff from this file. Product
#  Lambdas are identical in every environment; only the tenants listed in
#  var.simulated_team_ids are flagged `simulated` and carry mock data. Their
#  outbound SMS and Follow Up Boss writes are captured in DynamoDB by the
#  product's own provider boundary (sms_provider.mjs / sim_store.mjs), never
#  sent.
#
#  The function is standalone (not in local.functions) so the shared for_each
#  maps — and therefore the prod plan — are untouched. It has no npm deps
#  (package.json dependencies = {}), so no install step is needed.
# ═══════════════════════════════════════════════════════════════════════════════

locals {
  simulator_count = var.simulator_enabled ? 1 : 0
  simulator_name  = "${local.prefix}-simulator"
}

resource "aws_iam_role" "simulator" {
  count              = local.simulator_count
  name               = local.simulator_name
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "simulator_basic" {
  count      = local.simulator_count
  role       = aws_iam_role.simulator[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "simulator" {
  count = local.simulator_count
  name  = "${local.simulator_name}-policy"
  role  = aws_iam_role.simulator[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Mock data for simulated tenants only (application-enforced via
        # SIM_TEAM_IDS): SIM/SIMSMS partitions, LEAD/CONV/APPT/LPP/AGENT
        # backfill, METADATA flag, PAUSE delete on resume.
        Sid      = "SimulatedTenantData"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:BatchWriteItem"]
        Resource = [local.table_arn, "${local.table_arn}/index/*"]
      },
      {
        # twilio.authToken → Twilio-signed inbound replies; crm_fub.x_system_key →
        # FUB-signed webhooks; anthropic.api_key → persona replies.
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.twilio.arn,
          aws_secretsmanager_secret.crm_fub.arn,
          aws_secretsmanager_secret.anthropic.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

data "archive_file" "simulator" {
  count       = local.simulator_count
  type        = "zip"
  source_dir  = "${path.module}/lambda_src/simulator"
  output_path = "${path.module}/.build/simulator.zip"
}

resource "aws_cloudwatch_log_group" "simulator" {
  count             = local.simulator_count
  name              = "/aws/lambda/${local.simulator_name}"
  retention_in_days = var.lambda_log_retention_days
}

resource "aws_lambda_function" "simulator" {
  count            = local.simulator_count
  function_name    = local.simulator_name
  description      = "DEV ONLY: simulator tick for simulated tenants (mock leads, persona replies, agent claims, takeovers)."
  role             = aws_iam_role.simulator[0].arn
  runtime          = var.lambda_runtime
  handler          = "index.handler"
  filename         = data.archive_file.simulator[0].output_path
  source_code_hash = data.archive_file.simulator[0].output_base64sha256
  timeout          = 300
  memory_size      = 512
  kms_key_arn      = aws_kms_key.main.arn

  # No reserved concurrency (a reservation fails on low-limit accounts); an
  # overlapping tick is harmless: the handler takes a per-tenant DynamoDB lock.

  environment {
    variables = merge(
      local.common_env,
      {
        SIM_TEAM_IDS    = join(",", var.simulated_team_ids)
        SIM_DAILY_LEADS = tostring(var.simulator_daily_leads)
      },
    )
  }

  depends_on = [aws_cloudwatch_log_group.simulator]
}

resource "aws_cloudwatch_event_rule" "simulator" {
  count               = local.simulator_count
  name                = "${local.simulator_name}-tick"
  description         = "Dev simulator tick for simulated tenants."
  schedule_expression = var.simulator_schedule
  state               = "ENABLED"
}

resource "aws_cloudwatch_event_target" "simulator" {
  count     = local.simulator_count
  rule      = aws_cloudwatch_event_rule.simulator[0].name
  target_id = "simulator-lambda"
  arn       = aws_lambda_function.simulator[0].arn
}

resource "aws_lambda_permission" "eb_simulator" {
  count         = local.simulator_count
  statement_id  = "AllowEventBridgeSimulator"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.simulator[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.simulator[0].arn
}
