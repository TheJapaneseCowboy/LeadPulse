# ═══════════════════════════════════════════════════════════════════════════════
#  validate_pr.tf — PR validation (no deploy).
#
#  On every pull request (opened / updated / reopened) a standalone CodeBuild
#  project runs the SAME `validate` path as the pipeline's Validate stage:
#    terraform fmt -check -recursive  +  terraform validate  +  node --test (tests/)
#  and reports pass/fail back to the PR as a GitHub status check. It NEVER
#  deploys and NEVER touches state — it runs `terraform init -backend=false`.
#
#  Auth reuses the CodeConnections GitHub connection you already authorized
#  (aws_codestarconnections_connection.github). Deploys still happen only on
#  pushes to `main` via the pipeline.
# ═══════════════════════════════════════════════════════════════════════════════

# Register the existing GitHub connection as CodeBuild's source credential
# (one per region/server_type/auth_type — this is the only GitHub source cred).
resource "aws_codebuild_source_credential" "github" {
  auth_type   = "CODECONNECTIONS"
  server_type = "GITHUB"
  token       = aws_codestarconnections_connection.github.arn
}

# ── Minimal role: logs only (validate neither deploys nor reads state/secrets) ──
resource "aws_iam_role" "codebuild_validate" {
  name = "${local.prefix}-validate"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "codebuild.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "codebuild_validate" {
  role = aws_iam_role.codebuild_validate.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "Logs"
      Effect   = "Allow"
      Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/codebuild/${local.prefix}-validate-pr:*"
    }]
  })
}

# ── The PR validation project (TF_COMMAND=validate drives buildspec.yml) ───────
resource "aws_codebuild_project" "validate_pr" {
  name          = "${local.prefix}-validate-pr"
  description   = "Runs fmt-check + terraform validate + node --test on every PR. No deploy."
  service_role  = aws_iam_role.codebuild_validate.arn
  build_timeout = 15

  artifacts { type = "NO_ARTIFACTS" }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/standard:7.0" # node 20 + terraform installable
    type            = "LINUX_CONTAINER"
    privileged_mode = false

    environment_variable {
      name  = "TF_VERSION"
      value = var.terraform_version
    }
    environment_variable {
      name  = "INFRA_DIR"
      value = var.infra_dir
    }
    environment_variable {
      name  = "TF_COMMAND"
      value = "validate" # fmt -check + validate + node --test; no backend, no apply
    }
  }

  source {
    type                = "GITHUB"
    location            = "https://github.com/${var.github_owner}/${var.github_repo}.git"
    git_clone_depth     = 1
    buildspec           = "cicd/buildspec.yml"
    report_build_status = true # surface the result as a PR status check
  }

  logs_config {
    cloudwatch_logs { group_name = "/aws/codebuild/${local.prefix}-validate-pr" }
  }

  depends_on = [aws_codebuild_source_credential.github]
}

# ── Webhook: fire the project on pull-request events only ──────────────────────
resource "aws_codebuild_webhook" "validate_pr" {
  project_name = aws_codebuild_project.validate_pr.name
  build_type   = "BUILD"

  filter_group {
    filter {
      type    = "EVENT"
      pattern = "PULL_REQUEST_CREATED,PULL_REQUEST_UPDATED,PULL_REQUEST_REOPENED"
    }
  }
}

output "validate_pr_project" {
  description = "CodeBuild project that validates every PR (fmt + validate + tests)."
  value       = aws_codebuild_project.validate_pr.name
}
