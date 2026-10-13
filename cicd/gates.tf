# ═════════════════════════════════════════════════════════════════════════════
# gates.tf — automated post-deployment quality gates (change proposal
# docs/CICD_Automated_Gates_Change_Proposal.pdf).
#
# DESIGN CONSTRAINTS (Karoly, 2026-09-29):
#   • Zero-trust: each gate runs in its OWN CodeBuild project with its OWN
#     role; permissions are enumerated resources, no account wildcards.
#   • Prod is never written: the prod gate role can invoke ONLY the
#     explicitly listed HTTP lambdas (bare {} payloads, rejected at
#     validation) and read DLQ depths + alarm states. No DynamoDB, no
#     secrets, no S3 writes except its own verdict file.
#   • Reversible: auto-approval is count-gated by var.enable_auto_approval
#     (default false). With the flag off, everything runs and reports but a
#     HUMAN still approves — flip the flag only after the gates have proven
#     themselves.
#   • Separation: gate code lives in cicd/gates/ and cicd/gates_lambda/ —
#     product lambdas in leadpulse_infra/lambda_src/ are untouched.
# ═════════════════════════════════════════════════════════════════════════════

locals {
  # MUST mirror cicd/gates/safety_map.mjs INVOKABLE (QA-reviewed control).
  # Drift consequence is fail-closed: an unlisted function's invoke is DENIED
  # by IAM and the sweep fails loudly.
  sweep_invokable = [
    "authorizer", "cal_google_oauth", "checkout", "dashboard",
    "fub_api_key_store", "fub_api_setup", "fub_oauth_callback", "fub_oauth_init",
    "fub_webhook_receiver", "ingest", "missed_call", "onboarding",
    "presignup_link", "pretoken", "session_exchange", "stripe_webhook", "waitlist",
  ]
  fn_arns_dev    = [for f in local.sweep_invokable : "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:leadpulse-dev-${f}"]
  fn_arns_prod   = [for f in local.sweep_invokable : "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:leadpulse-prod-${f}"]
  verdict_prefix = "gate-verdicts"
}

# ── Gate-Dev: cold-start sweep + E2E lead journey (dev only) ─────────────────
resource "aws_iam_role" "gate_dev" {
  name = "${local.prefix}-gate-dev"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "codebuild.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "gate_dev" {
  name = "${local.prefix}-gate-dev-policy"
  role = aws_iam_role.gate_dev.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid    = "Logs", Effect = "Allow",
        Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/codebuild/${local.prefix}-gate-dev*" },
      { Sid    = "Artifacts", Effect = "Allow",
        Action = ["s3:GetObject", "s3:GetObjectVersion"],
      Resource = "${aws_s3_bucket.artifacts.arn}/*" },
      { Sid    = "VerdictWrite", Effect = "Allow",
        Action = "s3:PutObject",
      Resource = "${aws_s3_bucket.artifacts.arn}/${local.verdict_prefix}/*" },
      { Sid    = "SweepInvokeDevOnly", Effect = "Allow",
        Action = "lambda:InvokeFunction",
      Resource = local.fn_arns_dev },
      { Sid    = "E2ESecretsDevOnly", Effect = "Allow",
        Action = "secretsmanager:GetSecretValue",
        Resource = [
          "arn:aws:secretsmanager:${var.aws_region}:${local.account_id}:secret:leadpulse/webhook/*",
          "arn:aws:secretsmanager:${var.aws_region}:${local.account_id}:secret:leadpulse/dev/twilio/main-*",
      ] },
      { Sid      = "E2EReadSmokeTeamDevOnly", Effect = "Allow",
        Action   = "dynamodb:GetItem",
        Resource = "arn:aws:dynamodb:${var.aws_region}:${local.account_id}:table/leadpulse-dev-master",
      Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["TEAM#${var.smoke_team_id}"] } } },
      { Sid    = "StartPlaywrightAfterDevDeploy", Effect = "Allow",
        Action = "codebuild:StartBuild",
      Resource = aws_codebuild_project.e2e_dev.arn },
    ]
  })
}

resource "aws_codebuild_project" "gate_dev" {
  name         = "${local.prefix}-gate-dev"
  service_role = aws_iam_role.gate_dev.arn
  artifacts { type = "CODEPIPELINE" }
  environment {
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/standard:7.0"
    type         = "LINUX_CONTAINER"
    environment_variable {
      name  = "GATE_ENV"
      value = "dev"
    }
    environment_variable {
      name  = "SMOKE_TEAM_ID"
      value = var.smoke_team_id
    }
    environment_variable {
      name  = "VERDICT_BUCKET"
      value = aws_s3_bucket.artifacts.bucket
    }
    environment_variable {
      name  = "VERDICT_PREFIX"
      value = local.verdict_prefix
    }
    environment_variable {
      name  = "E2E_PROJECT_NAME"
      value = "${local.prefix}-e2e-dev"
    }
  }
  source {
    type      = "CODEPIPELINE"
    buildspec = "cicd/gates/buildspec_gates.yml"
  }
}

# ── Gate-Prod: read-only smoke + safe-listed cold-start sweep ────────────────
resource "aws_iam_role" "gate_prod" {
  name = "${local.prefix}-gate-prod"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "codebuild.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "gate_prod" {
  name = "${local.prefix}-gate-prod-policy"
  role = aws_iam_role.gate_prod.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid    = "Logs", Effect = "Allow",
        Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/codebuild/${local.prefix}-gate-prod*" },
      { Sid    = "Artifacts", Effect = "Allow",
        Action = ["s3:GetObject", "s3:GetObjectVersion"],
      Resource = "${aws_s3_bucket.artifacts.arn}/*" },
      { Sid    = "VerdictWrite", Effect = "Allow",
        Action = "s3:PutObject",
      Resource = "${aws_s3_bucket.artifacts.arn}/${local.verdict_prefix}/*" },
      # Explicit ARNs — this role CANNOT invoke consumers/schedulers even if
      # the safety map were edited without review (defense in depth).
      { Sid    = "SweepInvokeSafeListOnly", Effect = "Allow",
        Action = "lambda:InvokeFunction",
      Resource = local.fn_arns_prod },
      { Sid    = "ReadDlqDepths", Effect = "Allow",
        Action = ["sqs:GetQueueUrl", "sqs:GetQueueAttributes"],
      Resource = "arn:aws:sqs:${var.aws_region}:${local.account_id}:leadpulse-prod-*" },
      { Sid    = "ReadAlarms", Effect = "Allow",
        Action = "cloudwatch:DescribeAlarms",
      Resource = "*" }, # DescribeAlarms does not support resource scoping
    ]
  })
}

resource "aws_codebuild_project" "gate_prod" {
  name         = "${local.prefix}-gate-prod"
  service_role = aws_iam_role.gate_prod.arn
  artifacts { type = "CODEPIPELINE" }
  environment {
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/standard:7.0"
    type         = "LINUX_CONTAINER"
    environment_variable {
      name  = "GATE_ENV"
      value = "prod"
    }
    environment_variable {
      name  = "VERDICT_BUCKET"
      value = aws_s3_bucket.artifacts.bucket
    }
    environment_variable {
      name  = "VERDICT_PREFIX"
      value = local.verdict_prefix
    }
  }
  source {
    type      = "CODEPIPELINE"
    buildspec = "cicd/gates/buildspec_gates.yml"
  }
}

# ── Auto-approver lambda (count-gated; fail-closed toward HUMAN approval) ────
data "archive_file" "approver" {
  type        = "zip"
  source_dir  = "${path.module}/gates_lambda/approver"
  output_path = "${path.module}/.build/approver.zip"
}

resource "aws_iam_role" "approver" {
  name = "${local.prefix}-gate-approver"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "approver" {
  name = "${local.prefix}-gate-approver-policy"
  role = aws_iam_role.approver.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid    = "Logs", Effect = "Allow",
        Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/lambda/${local.prefix}-gate-approver*" },
      { Sid    = "ApproveThisPipelineOnly", Effect = "Allow",
        Action = ["codepipeline:GetPipelineState", "codepipeline:GetPipelineExecution", "codepipeline:PutApprovalResult"],
      Resource = [aws_codepipeline.main.arn, "${aws_codepipeline.main.arn}/*"] },
      { Sid    = "ReadVerdictsOnly", Effect = "Allow",
        Action = "s3:GetObject",
      Resource = "${aws_s3_bucket.artifacts.arn}/${local.verdict_prefix}/*" },
    ]
  })
}

resource "aws_lambda_function" "approver" {
  function_name    = "${local.prefix}-gate-approver"
  role             = aws_iam_role.approver.arn
  runtime          = "nodejs20.x"
  handler          = "index.handler"
  timeout          = 30
  memory_size      = 128
  filename         = data.archive_file.approver.output_path
  source_code_hash = data.archive_file.approver.output_base64sha256
  description      = "Auto-resolves Approve-Prod when plan is safe and all gates are green. Fail-closed: any doubt leaves the approval to a human."
  environment {
    variables = {
      PIPELINE_NAME  = aws_codepipeline.main.name
      VERDICT_BUCKET = aws_s3_bucket.artifacts.bucket
    }
  }
}

resource "aws_cloudwatch_event_rule" "approval_started" {
  count       = var.enable_auto_approval ? 1 : 0
  name        = "${local.prefix}-approval-started"
  description = "Approve-Prod entered — trigger the gate approver"
  event_pattern = jsonencode({
    source      = ["aws.codepipeline"]
    detail-type = ["CodePipeline Action Execution State Change"]
    detail = {
      pipeline = [aws_codepipeline.main.name]
      stage    = ["Approve-Prod"]
      action   = ["ManualApproval"]
      state    = ["STARTED"]
    }
  })
}

resource "aws_cloudwatch_event_target" "approval_started" {
  count = var.enable_auto_approval ? 1 : 0
  rule  = aws_cloudwatch_event_rule.approval_started[0].name
  arn   = aws_lambda_function.approver.arn
}

resource "aws_lambda_permission" "approver_events" {
  count         = var.enable_auto_approval ? 1 : 0
  statement_id  = "AllowEventBridgeApprovalStarted"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.approver.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.approval_started[0].arn
}

# ── E2E-Dev: Playwright customer journey against the DEV portal ─────────────
# Separate project (browsers take ~1 min to install) so Gate-Dev stays fast.
# Started by Gate-Dev at the end of every dev deployment (async, non-blocking)
# and by a daily schedule; the scheduled run exits early when nothing was
# deployed since the last run (cicd/gates/e2e_should_run.mjs). Source is the
# GitHub branch through the same CodeStar connection as the pipeline, so a
# scheduled build tests what is on main. Stripe TEST mode + simulated tenant:
# see e2e/README.txt. Dev only: the role can read the dev e2e secret, write its
# own verdicts, and list this pipeline's action executions — nothing else.
resource "aws_iam_role" "e2e_dev" {
  name = "${local.prefix}-e2e-dev"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "codebuild.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "e2e_dev" {
  name = "${local.prefix}-e2e-dev-policy"
  role = aws_iam_role.e2e_dev.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid    = "Logs", Effect = "Allow",
        Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/codebuild/${local.prefix}-e2e-dev*" },
      { Sid    = "VerdictReadWrite", Effect = "Allow",
        Action = ["s3:PutObject", "s3:GetObject"],
      Resource = "${aws_s3_bucket.artifacts.arn}/${local.verdict_prefix}/e2e/*" },
      { Sid    = "E2ESecretDevOnly", Effect = "Allow",
        Action = "secretsmanager:GetSecretValue",
      Resource = "arn:aws:secretsmanager:${var.aws_region}:${local.account_id}:secret:leadpulse/dev/e2e-*" },
      { Sid    = "ReadThisPipelineHistory", Effect = "Allow",
        Action = ["codepipeline:ListActionExecutions"],
      Resource = aws_codepipeline.main.arn },
      # A GITHUB-source CodeBuild project fetches the clone token itself, so the
      # role needs GetConnectionToken/GetConnection on top of UseConnection
      # (first run failed at DOWNLOAD_SOURCE: "Access denied to connection").
      { Sid = "SourceConnection", Effect = "Allow",
        Action = ["codestar-connections:UseConnection", "codestar-connections:GetConnectionToken", "codestar-connections:GetConnection",
        "codeconnections:UseConnection", "codeconnections:GetConnectionToken", "codeconnections:GetConnection"],
      Resource = aws_codestarconnections_connection.github.arn },
    ]
  })
}

resource "aws_codebuild_project" "e2e_dev" {
  name          = "${local.prefix}-e2e-dev"
  service_role  = aws_iam_role.e2e_dev.arn
  build_timeout = 30
  artifacts { type = "NO_ARTIFACTS" }
  environment {
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/standard:7.0"
    type         = "LINUX_CONTAINER"
    environment_variable {
      name  = "PIPELINE_NAME"
      value = aws_codepipeline.main.name
    }
    environment_variable {
      name  = "VERDICT_BUCKET"
      value = aws_s3_bucket.artifacts.bucket
    }
    environment_variable {
      name  = "VERDICT_PREFIX"
      value = local.verdict_prefix
    }
    environment_variable {
      name  = "FORCE_RUN"
      value = "false"
    }
  }
  source {
    type            = "GITHUB"
    location        = "https://github.com/${var.github_owner}/${var.github_repo}.git"
    git_clone_depth = 1
    buildspec       = "cicd/gates/buildspec_e2e.yml"
  }
  source_version = var.github_branch
}

resource "aws_codebuild_source_credential" "github" {
  auth_type   = "CODECONNECTIONS"
  server_type = "GITHUB"
  token       = aws_codestarconnections_connection.github.arn
}

# Daily at 13:00 UTC (08:00 Central): run if dev changed since the last run.
resource "aws_iam_role" "e2e_schedule" {
  name = "${local.prefix}-e2e-schedule"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "events.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "e2e_schedule" {
  name = "${local.prefix}-e2e-schedule-policy"
  role = aws_iam_role.e2e_schedule.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "codebuild:StartBuild", Resource = aws_codebuild_project.e2e_dev.arn }]
  })
}

resource "aws_cloudwatch_event_rule" "e2e_daily" {
  name                = "${local.prefix}-e2e-daily"
  description         = "Daily Playwright run against the dev portal (skips when nothing was deployed)"
  schedule_expression = "cron(0 13 * * ? *)"
}

resource "aws_cloudwatch_event_target" "e2e_daily" {
  rule     = aws_cloudwatch_event_rule.e2e_daily.name
  arn      = aws_codebuild_project.e2e_dev.arn
  role_arn = aws_iam_role.e2e_schedule.arn
}
