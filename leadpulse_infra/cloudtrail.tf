# ─────────────────────────────────────────────────────────────────────────────
# cloudtrail.tf — CloudTrail audit trail and its dedicated encrypted S3 bucket.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── CloudTrail ─────────────────────────────────────────────────────────────────
# Security Spec §12: "CloudTrail enabled — all API calls logged for audit."
resource "aws_s3_bucket" "trail" {
  bucket        = "${local.prefix}-cloudtrail-${local.account_id}"
  force_destroy = true # allow Terraform to empty + replace the bucket on env rename (logs are disposable)
}

resource "aws_s3_bucket_public_access_block" "trail" {
  bucket                  = aws_s3_bucket.trail.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "trail" {
  bucket = aws_s3_bucket.trail.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.main.arn
    }
  }
}

data "aws_iam_policy_document" "trail_bucket" {
  statement {
    sid     = "AWSCloudTrailAclCheck"
    actions = ["s3:GetBucketAcl"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    resources = [aws_s3_bucket.trail.arn]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = ["arn:aws:cloudtrail:${local.region}:${local.account_id}:trail/${local.prefix}-trail"]
    }
  }
  statement {
    sid     = "AWSCloudTrailWrite"
    actions = ["s3:PutObject"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    resources = ["${aws_s3_bucket.trail.arn}/AWSLogs/${local.account_id}/*"]
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = ["arn:aws:cloudtrail:${local.region}:${local.account_id}:trail/${local.prefix}-trail"]
    }
  }
}

resource "aws_s3_bucket_policy" "trail" {
  bucket = aws_s3_bucket.trail.id
  policy = data.aws_iam_policy_document.trail_bucket.json
}

# ── KAN-63: CloudTrail → CloudWatch Logs ─────────────────────────────────────
# AWS/Cognito exposes NO failure metric, so the failed-auth alarm must be built
# from CloudTrail events (cognito-idp calls carrying an errorCode). That
# requires the trail to also deliver to a CloudWatch Logs group.
# kms_key_id intentionally omitted (same shared-CMK reasoning as the trail).
# COST (2026-12-12): the first copy of management events in an account is free;
# a SECOND trail bills every event again ($2 per 100k). One trail per account is
# enough: it is multi-region and records every env's API calls, Cognito included.
# var.enable_cloudtrail = false drops this env's trail, its Logs group and role.
# The S3 audit bucket is kept on purpose (existing logs stay, ~$0).
resource "aws_cloudwatch_log_group" "trail" {
  count             = var.enable_cloudtrail ? 1 : 0
  name              = "/aws/cloudtrail/${local.prefix}-trail"
  retention_in_days = 30 # alarms evaluate minutes; S3 keeps the long-term audit copy
}

data "aws_iam_policy_document" "trail_to_logs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "trail_to_logs" {
  count              = var.enable_cloudtrail ? 1 : 0
  name               = "${local.prefix}-trail-to-logs"
  assume_role_policy = data.aws_iam_policy_document.trail_to_logs_assume.json
}

resource "aws_iam_role_policy" "trail_to_logs" {
  count = var.enable_cloudtrail ? 1 : 0
  name  = "${local.prefix}-trail-to-logs"
  role  = aws_iam_role.trail_to_logs[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.trail[0].arn}:*"
    }]
  })
}

resource "aws_cloudtrail" "main" {
  count                         = var.enable_cloudtrail ? 1 : 0
  name                          = "${local.prefix}-trail"
  s3_bucket_name                = aws_s3_bucket.trail.bucket
  include_global_service_events = true
  is_multi_region_trail         = true
  enable_log_file_validation    = true
  # kms_key_id omitted: CloudTrail requires a specific key policy condition
  # (kms:EncryptionContext:aws:cloudtrail:arn) that conflicts with the shared CMK.
  # S3 server-side encryption on the trail bucket already protects the logs.

  # KAN-63: feed CloudWatch Logs for the Cognito failed-auth metric filter.
  cloud_watch_logs_group_arn = "${aws_cloudwatch_log_group.trail[0].arn}:*"
  cloud_watch_logs_role_arn  = aws_iam_role.trail_to_logs[0].arn

  event_selector {
    read_write_type           = "All"
    include_management_events = true
  }

  depends_on = [aws_s3_bucket_policy.trail]
}

# `moved` blocks: the no-count → count form is a state rename, not a replace, so
# the prod plan (enable_cloudtrail = true) shows zero changes for the trail.
moved {
  from = aws_cloudwatch_log_group.trail
  to   = aws_cloudwatch_log_group.trail[0]
}
moved {
  from = aws_iam_role.trail_to_logs
  to   = aws_iam_role.trail_to_logs[0]
}
moved {
  from = aws_iam_role_policy.trail_to_logs
  to   = aws_iam_role_policy.trail_to_logs[0]
}
moved {
  from = aws_cloudtrail.main
  to   = aws_cloudtrail.main[0]
}
