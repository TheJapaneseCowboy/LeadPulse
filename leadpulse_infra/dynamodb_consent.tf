# ─────────────────────────────────────────────────────────────────────────────
# Consent / compliance audit table (KAN-25) — kept SEPARATE from the master
# table for isolation, long retention, and quick querying of "which agent, when,
# and which lead source granted the right to reach out."
#
#   PK = TEAM#<teamId>              SK = <phone>#<recordedMs>   (per-lead proof + per-tenant export)
#   GSI consent-agent-index  : agent_key  = TEAM#<teamId>#AGENT#<agentId>  + recorded_at
#   GSI consent-source-index : source_key = TEAM#<teamId>#SRC#<source>     + recorded_at
# ─────────────────────────────────────────────────────────────────────────────
resource "aws_dynamodb_table" "consent" {
  name                        = "${local.prefix}-consent"
  deletion_protection_enabled = true
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"

  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }
  attribute {
    name = "agent_key"
    type = "S"
  }
  attribute {
    name = "source_key"
    type = "S"
  }
  attribute {
    name = "recorded_at"
    type = "S"
  }

  # Which agent's outreach was authorized, ordered by time.
  global_secondary_index {
    name            = "consent-agent-index"
    hash_key        = "agent_key"
    range_key       = "recorded_at"
    projection_type = "ALL"
  }

  # Which lead source granted the right, ordered by time.
  global_secondary_index {
    name            = "consent-source-index"
    hash_key        = "source_key"
    range_key       = "recorded_at"
    projection_type = "ALL"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.main.arn
  }
}
