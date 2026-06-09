# =============================================================================
# waitlist.tf — dedicated DynamoDB table + IAM + API wiring for waitlist signups
#
# Drop this file into your Terraform directory as-is. It references resources you
# already have: local.prefix, var.environment, aws_kms_key.main,
# data.aws_iam_policy_document.lambda_assume, and aws_apigatewayv2_api.main.
#
# Two things you ALSO add to existing files (shown in the chat):
#   1. a "waitlist" entry in your local.functions map (so the Lambda is built)
#   2. the Lambda source at functions/waitlist/index.mjs
# =============================================================================

# --- Dedicated contacts table (separate from leadpulse_master) ---
# Email is the partition key: one record per contact, perfect for an email CMS.

resource "aws_dynamodb_table" "waitlist" {
  name                        = "${local.prefix}-waitlist"
  deletion_protection_enabled = true
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "email"

  # The main schema
  attribute {
    name = "email"
    type = "S"
  }

  # Attributes for the GSI
  attribute {
    name = "gsi_all"
    type = "S"
  }
  attribute {
    name = "created_at"
    type = "S"
  }

  global_secondary_index {
    name            = "by-created"
    hash_key        = "gsi_all"
    range_key       = "created_at"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.main.arn
  }

  tags = {
    Project     = "leadpulse"
    Environment = var.environment
    Purpose     = "waitlist-marketing-contacts"
  }
}
