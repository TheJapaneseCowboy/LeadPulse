# ─────────────────────────────────────────────────────────────────────────────
# state_backend.tf — remote, locked Terraform state shared by all environments.
#
# Two environments in one account require ISOLATED state. We use one encrypted,
# versioned S3 bucket + one DynamoDB lock table, with a DIFFERENT state `key`
# per environment (see backend-prod.s3.tfbackend / backend-staging.s3.tfbackend).
#
# These bootstrap resources are owned by the shared-DNS environment (prod), so
# they are created exactly once. Bootstrap order is in MULTI_ENV_GUIDE.md:
#   1. apply prod with the backend COMMENTED (local state) to create these,
#   2. uncomment the backend in versions.tf and `init -migrate-state` for prod,
#   3. `init` staging against the same bucket with its own key.
# A migration only moves state LOCATION — your prod resources are not changed.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "tfstate" {
  count  = local.manage_shared_dns ? 1 : 0
  bucket = "${var.project}-tfstate-${local.account_id}"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "tfstate" {
  count  = local.manage_shared_dns ? 1 : 0
  bucket = aws_s3_bucket.tfstate[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  count  = local.manage_shared_dns ? 1 : 0
  bucket = aws_s3_bucket.tfstate[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.main.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "tfstate" {
  count                   = local.manage_shared_dns ? 1 : 0
  bucket                  = aws_s3_bucket.tfstate[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_dynamodb_table" "tf_locks" {
  count        = local.manage_shared_dns ? 1 : 0
  name         = "${var.project}-tf-locks"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }
}
