# ─────────────────────────────────────────────────────────────────────────────
# DynamoDB — SINGLE TABLE "leadpulse_master"
#
# Partition Key contract (Security Spec §3):
#   TEAM#<TeamId>           → team config, agent profiles, routing queue
#   TEAM#<TeamId>#LEAD      → lead records
#   TEAM#<TeamId>#CONV      → conversation messages
#   TEAM#<TeamId>#APPT      → appointments
#   TEAM#<TeamId>#NURTURE   → nurture queue entries
#   TEAM#<TeamId>#LPP       → LPP event log
#   NONCE#<TeamId>#<nonce>  → replay-prevention nonces (TTL 10 min)
#   DEDUP#<TeamId>#<hash>   → lead dedup records (TTL 48 h)
#
# Isolation guarantee: the dashboard Lambda assumes a tenant-scoped IAM role
# whose policy uses ForAllValues:StringLike on dynamodb:LeadingKeys to enforce
# that every key in a request starts with TEAM#<teamId> or TEAM#<teamId>#*.
# No cross-tenant read is possible even with buggy application code.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_dynamodb_table" "main" {
  name                        = "${local.prefix}-master"
  deletion_protection_enabled = true
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"

  # Base keys
  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }

  # GSI1 attributes — lead status index (tenant-scoped, broker dashboard)
  # gsi1pk = TEAM#<TeamId>#LEAD  (sparse: only set on lead records)
  # gsi1sk = <status>#<created_at>
  attribute {
    name = "gsi1pk"
    type = "S"
  }
  attribute {
    name = "gsi1sk"
    type = "S"
  }

  # GSI2 attribute — Twilio number lookup (system only, ingest path)
  attribute {
    name = "twilio_number"
    type = "S"
  }

  # GSI1: query a tenant's leads by status, ordered by creation time.
  # PK stays within one tenant (gsi1pk = TEAM#<TeamId>#LEAD) so it is
  # tenant-scoped and safe under LeadingKeys enforcement.
  global_secondary_index {
    name            = "lead-status-index"
    hash_key        = "gsi1pk"
    range_key       = "gsi1sk"
    projection_type = "ALL"
  }

  # GSI2: resolve which team owns a Twilio phone number.
  # SYSTEM-ONLY — the tenant-scoped role has no access to this index.
  global_secondary_index {
    name            = "twilio-number-index"
    hash_key        = "twilio_number"
    projection_type = "ALL"
  }

  # GSI3 attributes — nurture due queue (sparse: only on pending nurture items)
  # due_bucket = "DUE" constant partition; due_at = ISO send-time. The nurture
  # lambda has queried this index since its FIX 2 rewrite, but the GSI was
  # never created — prod nurture threw ValidationException on every run
  # (leadpulse-prod-nurture-error-rate ALARM, 2026-09-28).
  attribute {
    name = "due_bucket"
    type = "S"
  }
  attribute {
    name = "due_at"
    type = "S"
  }

  # GSI3: nurture messages due for sending, ordered by due time. SYSTEM-ONLY.
  global_secondary_index {
    name            = "due-index"
    hash_key        = "due_bucket"
    range_key       = "due_at"
    projection_type = "ALL"
  }

  # TTL — different entity types set different expiry epochs at write time
  # (KAN-69: TTL is a HOT-WINDOW bound, not deletion — the stream archiver
  # persists LEAD/CONV/OPTOUT items to S3 on expiry; see archive.tf):
  #   Lead contact data:   180 days (then S3 archive)
  #   Conversation bodies: 180 days (then S3 archive)
  #   LPP event logs:      2 years
  #   Nonce records:       10 minutes
  #   Dedup records:       48 hours / 90 days (FUB)
  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  # KAN-69: stream feeds the S3 archiver Lambda (archive.tf). OLD_IMAGE is
  # required so TTL REMOVE events carry the final item state.
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.main.arn
  }
}
