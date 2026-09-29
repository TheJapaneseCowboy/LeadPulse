# ═══════════════════════════════════════════════════════════════════════════════
#  cicd/main.tf — AWS-native CI/CD for the LeadPulse two-environment stack.
#
#  Pipeline (CodePipeline):
#    Source (GitHub)         → pull the repo on push to the deploy branch
#    Validate (CodeBuild)    → terraform fmt -check + validate + node --test
#    Deploy-Dev (CodeBuild)  → terraform apply  -var-file=dev.tfvars   (auto)
#    Plan-Prod (CodeBuild)   → terraform plan   -var-file=prod.tfvars  → tfplan
#    Approve-Prod (manual)   → a human reviews the prod plan, then approves
#    Apply-Prod (CodeBuild)  → terraform apply  the SAVED tfplan
#
#  This config has its OWN state (cicd/terraform.tfstate). Apply it ONCE to
#  bootstrap the pipeline; thereafter every push to the branch promotes
#  dev → (approval) → prod with no local terraform.
# ═══════════════════════════════════════════════════════════════════════════════

terraform {
  # The S3 backend below uses `use_lockfile` (native locking), which Terraform
  # < 1.10 rejects. Require >= 1.10 so a stale local CLI fails with a clear
  # message instead of a cryptic backend error.
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
  }
  backend "s3" {} # init with -backend-config=backend.s3.tfbackend
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = {
      Project   = var.project
      Component = "cicd"
      ManagedBy = "terraform"
    }
  }
}

data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  prefix     = "${var.project}-cicd"
  # Common CodeBuild env: which backend + tfvars + secret injection.
  tf_secret = aws_secretsmanager_secret.cicd.name
}

# ── GitHub source connection (authorize once in the console after apply) ──────
resource "aws_codestarconnections_connection" "github" {
  name          = "${local.prefix}-github"
  provider_type = "GitHub"
}

# ── Artifact bucket ───────────────────────────────────────────────────────────
resource "aws_s3_bucket" "artifacts" {
  bucket        = "${local.prefix}-artifacts-${local.account_id}"
  force_destroy = true
}
resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ── CI secret: the TF_VARs the deploys need (fill once, post-apply) ───────────
resource "aws_secretsmanager_secret" "cicd" {
  name        = "leadpulse/cicd/secrets"
  description = "TF_VARs the pipeline injects into terraform apply (dev/staging basic-auth pw)."
}
resource "aws_secretsmanager_secret_version" "cicd" {
  secret_id = aws_secretsmanager_secret.cicd.id
  secret_string = jsonencode({
    site_basic_auth_password = "REPLACE_ME"
  })
  lifecycle { ignore_changes = [secret_string] }
}

# ── IAM: CodeBuild deploy role ────────────────────────────────────────────────
# It runs `terraform apply` over the WHOLE stack (Lambda, IAM, DynamoDB, Cognito,
# CloudFront, ACM, Route53, KMS, Secrets, SQS, …) so it needs broad rights.
# AdministratorAccess is the pragmatic deploy identity; lock it down later with a
# permission boundary or an OU SCP (only this pipeline can assume it).
resource "aws_iam_role" "codebuild" {
  name = "${local.prefix}-codebuild"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "codebuild.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}
resource "aws_iam_role_policy_attachment" "codebuild_admin" {
  role       = aws_iam_role.codebuild.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}
# Minimal extras the build itself needs (logs + artifacts + the CI secret).
resource "aws_iam_role_policy" "codebuild_extra" {
  role = aws_iam_role.codebuild.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/codebuild/${local.prefix}-*"
      },
      {
        Sid      = "Artifacts"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:GetBucketLocation"]
        Resource = ["${aws_s3_bucket.artifacts.arn}", "${aws_s3_bucket.artifacts.arn}/*"]
      },
      {
        Sid      = "ReadCiSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.cicd.arn
      }
    ]
  })
}

# ── IAM: CodePipeline role ────────────────────────────────────────────────────
resource "aws_iam_role" "codepipeline" {
  name = "${local.prefix}-codepipeline"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "codepipeline.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}
resource "aws_iam_role_policy" "codepipeline" {
  role = aws_iam_role.codepipeline.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Artifacts"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:GetBucketLocation", "s3:ListBucket"]
        Resource = ["${aws_s3_bucket.artifacts.arn}", "${aws_s3_bucket.artifacts.arn}/*"]
      },
      {
        Sid      = "Build"
        Effect   = "Allow"
        Action   = ["codebuild:BatchGetBuilds", "codebuild:StartBuild"]
        Resource = "*"
      },
      {
        Sid      = "UseConnection"
        Effect   = "Allow"
        Action   = "codestar-connections:UseConnection"
        Resource = aws_codestarconnections_connection.github.arn
      }
    ]
  })
}

# ── CodeBuild projects ────────────────────────────────────────────────────────
# One reusable buildspec (cicd/buildspec.yml); behaviour is driven by env vars.
locals {
  tf_secret_envs = [
    # Google OAuth creds are read by the infra directly from Secrets Manager
    # (leadpulse[/dev]/google/oauth) via a data source — the CodeBuild role's
    # AdministratorAccess can read them — so they are NOT injected as TF_VARs.
    # Only the dev/staging edge Basic-Auth password is still a TF_VAR.
    { name = "TF_VAR_site_basic_auth_password", value = "${local.tf_secret}:site_basic_auth_password", type = "SECRETS_MANAGER" },
  ]
}

resource "aws_codebuild_project" "build" {
  for_each = {
    validate   = { command = "validate", backend = "", varfile = "", secrets = false }
    deploy_dev = { command = "apply-auto", backend = "backend-dev.s3.tfbackend", varfile = "dev.tfvars", secrets = true }
    plan_prod  = { command = "plan", backend = "backend-prod.s3.tfbackend", varfile = "prod.tfvars", secrets = true }
    apply_prod = { command = "apply-auto", backend = "backend-prod.s3.tfbackend", varfile = "prod.tfvars", secrets = true }
  }

  name         = "${local.prefix}-${each.key}"
  service_role = aws_iam_role.codebuild.arn

  artifacts { type = "CODEPIPELINE" }

  environment {
    compute_type    = "BUILD_GENERAL1_MEDIUM"
    image           = "aws/codebuild/standard:7.0" # node 20 + npm + zip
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
      value = each.value.command
    }
    environment_variable {
      name  = "TF_BACKEND_CONFIG"
      value = each.value.backend
    }
    environment_variable {
      name  = "TF_VAR_FILE"
      value = each.value.varfile
    }
    environment_variable {
      name  = "ARTIFACT_BUCKET"
      value = aws_s3_bucket.artifacts.bucket
    }
    dynamic "environment_variable" {
      for_each = each.value.secrets ? local.tf_secret_envs : []
      content {
        name  = environment_variable.value.name
        value = environment_variable.value.value
        type  = environment_variable.value.type
      }
    }
  }

  source {
    type      = "CODEPIPELINE"
    buildspec = "cicd/buildspec.yml"
  }

  logs_config {
    cloudwatch_logs { group_name = "/aws/codebuild/${local.prefix}-${each.key}" }
  }
}

# ── CodePipeline ──────────────────────────────────────────────────────────────
resource "aws_codepipeline" "main" {
  name     = "${local.prefix}-pipeline"
  role_arn = aws_iam_role.codepipeline.arn

  artifact_store {
    type     = "S3"
    location = aws_s3_bucket.artifacts.bucket
  }

  stage {
    name = "Source"
    action {
      name             = "GitHub"
      category         = "Source"
      owner            = "AWS"
      provider         = "CodeStarSourceConnection"
      version          = "1"
      output_artifacts = ["source"]
      configuration = {
        ConnectionArn    = aws_codestarconnections_connection.github.arn
        FullRepositoryId = "${var.github_owner}/${var.github_repo}"
        BranchName       = var.github_branch
        DetectChanges    = "true"
      }
    }
  }

  stage {
    name = "Validate"
    action {
      name            = "Validate"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration   = { ProjectName = aws_codebuild_project.build["validate"].name }
    }
  }

  stage {
    name = "Deploy-Dev"
    action {
      name            = "ApplyDev"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration   = { ProjectName = aws_codebuild_project.build["deploy_dev"].name }
    }
  }

  stage {
    # G2+G3: a red gate STOPS the pipeline here — prod untouched.
    name = "Gate-Dev"
    action {
      name            = "SweepAndE2E"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration   = { ProjectName = aws_codebuild_project.gate_dev.name }
    }
  }

  stage {
    name = "Plan-Prod"
    action {
      name            = "PlanProd"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration   = { ProjectName = aws_codebuild_project.build["plan_prod"].name }
    }
  }

  stage {
    name = "Approve-Prod"
    action {
      name     = "ManualApproval"
      category = "Approval"
      owner    = "AWS"
      provider = "Manual"
      version  = "1"
      configuration = {
        CustomData = "Review the Plan-Prod CodeBuild logs, then approve to apply to PRODUCTION."
      }
    }
  }

  stage {
    name = "Apply-Prod"
    action {
      name            = "ApplyProd"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"] # re-plan + apply in one fresh container (gated by the approval above)
      configuration   = { ProjectName = aws_codebuild_project.build["apply_prod"].name }
    }
  }

  stage {
    # G4: read-only prod smoke + safe-listed sweep. Failure pages via the
    # pipeline-failure path; rollback remains git revert + push.
    name = "Gate-Prod"
    action {
      name            = "ProdSmoke"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration   = { ProjectName = aws_codebuild_project.gate_prod.name }
    }
  }
}

output "github_connection_arn" {
  description = "Authorize this connection ONCE in the console (it starts PENDING)."
  value       = aws_codestarconnections_connection.github.arn
}
output "pipeline_name" {
  value = aws_codepipeline.main.name
}
output "ci_secret_name" {
  description = "Fill this with google_client_id/secret + site_basic_auth_password."
  value       = aws_secretsmanager_secret.cicd.name
}
