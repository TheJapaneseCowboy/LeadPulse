# ─────────────────────────────────────────────────────────────────────────────
# KMS — Customer-managed key (CMK). Encrypts every tenant data store:
#   DynamoDB (all entities), SQS queues, Secrets Manager, CloudWatch log groups.
# Security spec §10: DynamoDB SSE + SQS CMK + CloudWatch CMK.
# Annual rotation enabled. 14-day deletion window (recoverable).
# ─────────────────────────────────────────────────────────────────────────────

data "aws_iam_policy_document" "kms_policy" {
  # Account root retains full admin; all usage governed by IAM policies on roles.
  statement {
    sid       = "RootAdmin"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  # AWS services encrypt/decrypt tenant data on Lambda's behalf.
  statement {
    sid = "ServiceEncryption"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
      "kms:ReEncrypt*",
      "kms:DescribeKey",
      "kms:CreateGrant",
    ]
    resources = ["*"]
    principals {
      type = "Service"
      identifiers = [
        "dynamodb.amazonaws.com",
        "sqs.amazonaws.com",
        "secretsmanager.amazonaws.com",
        "logs.${local.region}.amazonaws.com",
      ]
    }
    condition {
      test     = "StringEquals"
      variable = "kms:CallerAccount"
      values   = [local.account_id]
    }
  }

# FOR FUTURE TO ENALBE ALL leadpulse-dev- Lambdas
  statement {
    sid       = "AllowAllProjectLambdasKMS"
    actions   = [
      "kms:Decrypt",
      "kms:GenerateDataKey"
    ]
    resources = ["*"] 
    principals {
      type        = "AWS"
      identifiers = ["*"] # This looks scary, but the condition below locks it down
    }
    condition {
      test     = "StringLike"
      variable = "aws:PrincipalArn"
      # This allows ANY role in your account that starts with your project prefix!
      values  = ["arn:aws:iam::${local.account_id}:role/${local.prefix}-*", 
      "arn:aws:sts::${local.account_id}:assumed-role/${local.prefix}-*/*"]
    }
  }
}

resource "aws_kms_key" "main" {
  description             = "${local.prefix} tenant data CMK"
  deletion_window_in_days = var.kms_deletion_window_days
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.kms_policy.json
}

resource "aws_kms_alias" "main" {
  name          = "alias/${local.prefix}-data"
  target_key_id = aws_kms_key.main.key_id
}
