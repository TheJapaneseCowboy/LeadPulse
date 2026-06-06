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
  name         = "${local.prefix}-waitlist"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "email"

  attribute {
    name = "email"
    type = "S"
  }

  # GSI for pulling all contacts in chronological order when you export to your
  # email marketing tool. Every item gets gsi_all = "CONTACT" so they share one
  # partition, sorted by created_at.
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

# --- API Gateway wiring on the existing HTTP API (public route, no authorizer) ---
resource "aws_apigatewayv2_integration" "waitlist" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["waitlist"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "waitlist" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/waitlist"
  target    = "integrations/${aws_apigatewayv2_integration.waitlist.id}"
}

resource "aws_lambda_permission" "apigw_waitlist" {
  statement_id  = "AllowAPIGWWaitlist"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["waitlist"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

output "waitlist_table_name" {
  value = aws_dynamodb_table.waitlist.name
}
