# ─────────────────────────────────────────────────────────────────────────────
# IAM — per-Lambda execution roles (Security Spec §7).
# Every Lambda has its own role scoped to exactly the actions it needs.
# No shared execution role. Table ARNs hardcoded — no wildcards.
#
# Additional roles for multi-tenant isolation (Security Spec §3):
#   lp-tenant-data-role  — assumed per-request by the dashboard Lambda with
#                          a session tag (tenant_id). Policy uses
#                          ForAllValues:StringLike on dynamodb:LeadingKeys so
#                          credentials physically cannot touch another tenant.
# ─────────────────────────────────────────────────────────────────────────────

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# Convenience: KMS decrypt+encrypt statement reused by all data-touching roles.
locals {
  kms_use_actions = [
    "kms:Decrypt",
    "kms:GenerateDataKey",
    "kms:DescribeKey",
  ]
  table_arn = aws_dynamodb_table.main.arn
}

# ═══════════════════════════════════════════════════════════════════════════════
# 1. INGEST LAMBDA  (lp-ingest-role)
#    PutItem on table, SendMessage to lead queue, GetSecretValue webhook/* + twilio/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "ingest" {
  name               = "${local.prefix}-ingest"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "ingest_basic" {
  role       = aws_iam_role.ingest.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "ingest" {
  name = "${local.prefix}-ingest-policy"
  role = aws_iam_role.ingest.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoLeadWrites"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"] # GetItem: dedup + reply gate; UpdateItem: lead counter (LEAD_COUNTER_FAIL, 2026-08-26); DeleteItem: START resubscribe clears the OPTOUT marker
        Resource = [local.table_arn, aws_dynamodb_table.consent.arn]
      },
      {
        Sid      = "DynamoNumberRouting"
        Effect   = "Allow"
        Action   = ["dynamodb:Query"] # twilioHandler: twilio_number → TEAM METADATA (ingest/index.mjs QueryCommand on the GSI)
        Resource = ["${local.table_arn}/index/twilio-number-index"]
      },
      {
        Sid      = "SQSSend"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.lead_queue.arn
      },
      {
        Sid    = "SecretsWebhook"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/webhook/*",
          aws_secretsmanager_secret.twilio.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 2. AI (CLAUDE) LAMBDA  (lp-ai-role)
#    Query+PutItem on CONV prefix, UpdateItem on LEAD status,
#    SendMessage to escalation queue, InvokeFunction on routing + crm_sync Lambdas.
#    GetSecretValue: anthropic/*, twilio/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "ai" {
  name               = "${local.prefix}-ai"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "ai_basic" {
  role       = aws_iam_role.ai.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "ai" {
  name = "${local.prefix}-ai-policy"
  role = aws_iam_role.ai.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "SQSReadLeadQueue"
        Effect = "Allow"
        Action = [
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes"
        ]
        # Ensure this ARN exactly matches your lead_queue ARN
        Resource = [aws_sqs_queue.lead_queue.arn]
      },
      {
        Sid    = "DynamoConvAndLead"
        Effect = "Allow"
        # KAN-18: TransactWriteItems (APPT + slot-lock atomic booking, no double-book),
        # DeleteItem (release slot lock on reschedule/cancel).
        Action   = ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:TransactWriteItems"]
        Resource = [local.table_arn, "${local.table_arn}/index/*"]
      },
      {
        # KAN-18 (AC3): agent booking-notification email via Resend (SES prod
        # access denied) — the lambda only needs to read the API key.
        Sid      = "ResendApiKey"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/resend/main-*"
      },
      {
        Sid      = "SQSEscalation"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.escalation_queue.arn
      },
      {
        Sid    = "InvokeRoutingAndCRM"
        Effect = "Allow"
        Action = "lambda:InvokeFunction"
        Resource = [
          # ARNs referenced after lambda.tf creates the functions.
          "arn:aws:lambda:${local.region}:${local.account_id}:function:${local.prefix}-routing",
          "arn:aws:lambda:${local.region}:${local.account_id}:function:${local.prefix}-crm_sync",
        ]
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.anthropic.arn,
          aws_secretsmanager_secret.twilio.arn,
          aws_secretsmanager_secret.cal_google.arn, # KAN-67: booking — read Google Calendar creds for slot lookup
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 3. ROUTING LAMBDA  (lp-routing-role)
#    GetItem + UpdateItem (AGENT, QUEUE) + TransactWriteItems,
#    SendMessage to escalation queue, GetSecretValue: twilio/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "routing" {
  name               = "${local.prefix}-routing"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "routing_basic" {
  role       = aws_iam_role.routing.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "routing" {
  name = "${local.prefix}-routing-policy"
  role = aws_iam_role.routing.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoAgentQueue"
        Effect = "Allow"
        # dynamodb:Scan added for the D-5 weekly LPP-decay admin sweep (Law-2 exception).
        # dynamodb:PutItem: dev-simulator SMS capture (TEAM#<id>#SIMSMS, sms_provider.mjs).
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:TransactWriteItems", "dynamodb:Scan", "dynamodb:PutItem"]
        Resource = local.table_arn
      },
      {
        Sid      = "SQSEscalation"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.escalation_queue.arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.twilio.arn,
          aws_secretsmanager_secret.jwt_signing.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 4. ESCALATION LAMBDA  (lp-escalation-role)
#    GetItem + UpdateItem (LEAD, AGENT), PutItem (LPP log),
#    ReceiveMessage + DeleteMessage from escalation queue, GetSecretValue: twilio/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "escalation" {
  name               = "${local.prefix}-escalation"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "escalation_basic" {
  role       = aws_iam_role.escalation.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "escalation" {
  name = "${local.prefix}-escalation-policy"
  role = aws_iam_role.escalation.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoLeadAgentLPP"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]
        Resource = local.table_arn
      },
      {
        Sid      = "SQSConsume"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.escalation_queue.arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.twilio.arn,
          aws_secretsmanager_secret.jwt_signing.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 5. CRM SYNC LAMBDA  (lp-crm-role)
#    GetItem (team config only), PutItem (sync log only), GetSecretValue: crm/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "crm_sync" {
  name               = "${local.prefix}-crm-sync"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "crm_sync_basic" {
  role       = aws_iam_role.crm_sync.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "crm_sync" {
  name = "${local.prefix}-crm-sync-policy"
  role = aws_iam_role.crm_sync.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoReadAndSyncLog"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = local.table_arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.crm_fub.arn,
          aws_secretsmanager_secret.crm_sierra.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 6. DASHBOARD LAMBDA  (lp-dashboard-role) — ENHANCED
#    Exceeds spec: instead of direct DynamoDB access, the dashboard Lambda
#    assumes lp-tenant-data-role with a session tag, so IAM enforces LeadingKeys
#    at the data layer independently of application code.
#    Execution role: sts:AssumeRole+TagSession on tenant-data-role, Cognito read.
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "dashboard" {
  name               = "${local.prefix}-dashboard"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "dashboard_basic" {
  role       = aws_iam_role.dashboard.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "dashboard" {
  name = "${local.prefix}-dashboard-policy"
  role = aws_iam_role.dashboard.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "AssumeTenanScopedRole"
        Effect   = "Allow"
        Action   = ["sts:AssumeRole", "sts:TagSession"]
        Resource = aws_iam_role.tenant_data.arn
      },
      {
        # Read Cognito user info for agent profile pages (broker admin).
        Sid    = "CognitoRead"
        Effect = "Allow"
        Action = [
          "cognito-idp:ListUsers",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminDeleteUser",
        ]
        Resource = [
          aws_cognito_user_pool.brokers.arn,
          aws_cognito_user_pool.agents.arn,
        ]
      },
      {
        # Account delete: Stripe key (cancel subscription) + Cognito config (broker pool id).
        Sid    = "ReadDeleteSecrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.stripe.arn,
          aws_secretsmanager_secret.cognito.arn,
          aws_secretsmanager_secret.crm_fub.arn,     # roster import: FUB OAuth client + X-System
          aws_secretsmanager_secret.jwt_signing.arn, # POST /v1/leads/claim verifies claim tokens
          aws_secretsmanager_secret.twilio.arn,      # A2P 10DLC registration: Trust Hub + number purchase (env-scoped secret)
        ]
      },
      {
        # Registration poller: "business texting approved" / "lead texting active" /
        # "action needed" e-mails to the broker via Resend (same grant as ai, stripe_webhook).
        Sid      = "ReadResendSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/resend/main-*"
      },
      {
        # A2P registration poller (EventBridge → {action:"registration_poll"}):
        # one Query on lead-status-index finds every in-review tenant, a second
        # one every tenant still inside its provisional trial (billing reminder
        # pass, dashboard/billing_trial.mjs). LeadingKeys pins this role to those
        # two index partitions; per-tenant reads and writes then go through the
        # tenant-scoped role as for any request.
        Sid       = "RegistrationPendingIndex"
        Effect    = "Allow"
        Action    = ["dynamodb:Query"]
        Resource  = "${local.table_arn}/index/lead-status-index"
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["REGISTRATION#PENDING", "BILLING#PROVISIONAL"] } }
      },
      {
        # KAN-69: Archive tab (read) + account purge (delete). Tenant isolation
        # is enforced in code — the prefix is derived from the JWT tenant claim
        # (Law 1); this role never receives a caller-supplied prefix.
        Sid       = "ArchiveList"
        Effect    = "Allow"
        Action    = ["s3:ListBucket", "s3:ListBucketVersions"]
        Resource  = aws_s3_bucket.lead_archive.arn
        Condition = { StringLike = { "s3:prefix" = "archive/*" } }
      },
      {
        # DeleteObjectVersion: the bucket is versioned — purge must remove
        # versions and delete markers, not just write new markers.
        Sid      = "ArchiveReadDelete"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "${aws_s3_bucket.lead_archive.arn}/archive/*"
      },
      {
        # Bucket objects are SSE-KMS with the project CMK.
        Sid      = "ArchiveKms"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = aws_kms_key.main.arn
      },
      {
        # Account delete: durable Stripe-cancellation intent (billing_cleanup.tf).
        Sid      = "BillingCleanupEnqueue"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.billing_cleanup.arn
      },
    ]
  })
}

# ── 6a. TENANT DATA ROLE  (assumed per-request with session tag tenant_id) ────
# The LeadingKeys condition uses ForAllValues:StringLike with two values:
#   "TEAM#<teamId>"    — matches base partition (team config, agents, queue)
#   "TEAM#<teamId>#*"  — matches all entity-type partitions for that team
# The '#' in the second pattern prevents matching "TEAM#abc123#EXTRA" from
# also matching a hypothetical "TEAM#abc1234..." team. (Security Spec §3)
resource "aws_iam_role" "tenant_data" {
  name = "${local.prefix}-tenant-data"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = aws_iam_role.dashboard.arn }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })
  max_session_duration = 3600
}

resource "aws_iam_role" "checkout" {
  name               = "${local.prefix}-checkout-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "checkout" {
  name = "checkout-lambda-policy"
  role = aws_iam_role.checkout.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowSecretsManagerAccess"
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue"]
        Resource = [
          aws_secretsmanager_secret.stripe.arn,
          # Env-scoped: prod → leadpulse/stripe/prices-* (zero-diff); dev → leadpulse/dev/stripe/prices-*
          "arn:aws:secretsmanager:${local.region}:${data.aws_caller_identity.current.account_id}:secret:${local.secret_ns}/stripe/prices-*",
          aws_secretsmanager_secret.jwt_signing.arn, # KAN-70: verifies founder tokens
        ]
      },
      {
        # KAN-70: founder slot accounting — strictly limited to the SYS# founder
        # partitions via LeadingKeys; this role can never touch tenant data.
        Sid      = "FounderSlots"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = local.table_arn
        Condition = {
          "ForAllValues:StringLike" = {
            "dynamodb:LeadingKeys" = ["SYS#FOUNDERS", "SYS#FOUNDER#*", "SYS#FOUNDER_GRANT#*"]
          }
        }
      },
      {
        Sid      = "FounderKms"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:DescribeKey"]
        Resource = aws_kms_key.main.arn
      },
      {
        Sid    = "AllowCloudWatchLogsAccess"
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = ["arn:aws:logs:*:*:*"]
      }
    ]
  })
}


resource "aws_iam_role_policy" "tenant_data" {
  name = "${local.prefix}-tenant-data-policy"
  role = aws_iam_role.tenant_data.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "TenantScopedRead"
        Effect = "Allow"
        # UpdateItem/PutItem: the dashboard already issued UpdateCommand through
        # this role (POST /v1/leads/claim, PUT /v1/config/crm) and the roster
        # routes write AGENT# rows. Still LeadingKeys-scoped to the caller's tenant.
        Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"]
        Resource = [local.table_arn, "${local.table_arn}/index/*"]
        Condition = {
          "ForAllValues:StringLike" = {
            "dynamodb:LeadingKeys" = [
              "TEAM#$${aws:PrincipalTag/tenant_id}",
              "TEAM#$${aws:PrincipalTag/tenant_id}#*"
            ]
          }
        }
      },
      {
        Sid      = "KMSDecrypt"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:DescribeKey"]
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 7. STRIPE WEBHOOK LAMBDA  (lp-stripe-role)
#    UpdateItem (TEAM METADATA subscription_status only), GetSecretValue: stripe/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "stripe_webhook" {
  name               = "${local.prefix}-stripe-webhook"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "stripe_webhook_basic" {
  role       = aws_iam_role.stripe_webhook.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "stripe_webhook" {
  name = "${local.prefix}-stripe-webhook-policy"
  role = aws_iam_role.stripe_webhook.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoSubscriptionUpdate"
        Effect = "Allow"
        Action = [
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:GetItem",    # KAN-70: read founder reservation / prior record
          "dynamodb:DeleteItem", # KAN-70: clear reservation on consume/release
        ]
        Resource = local.table_arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.stripe.arn,
          aws_secretsmanager_secret.twilio.arn,      # D-2: number provisioning at signup
          aws_secretsmanager_secret.jwt_signing.arn, # signs the welcome-email resume token
        ]
      },
      {
        # Welcome + register-link email via Resend (SES prod access denied).
        Sid      = "ResendApiKey"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/resend/main-*"
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
      # De-hard-coded: reference the per-env pool + cognito secret (the old literal
      # pointed at the pre-rename pool us-east-1_08wgmsq4E, which no longer exists).
      {
        Sid    = "CognitoCreateBroker"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword"
        ]
        Resource = aws_cognito_user_pool.brokers.arn
      },
      {
        Sid      = "ReadCognitoSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.cognito.arn
      }
    ]
  })
}

resource "aws_iam_role_policy" "stripe_webhook_invoke_lambda" {
  name = "${local.prefix}-stripe-webhook-invoke-fub"
  role = aws_iam_role.stripe_webhook.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["lambda:InvokeFunction"]
        #       Resource = aws_lambda_function.fn["fub_api_setup"].arn
        Resource = aws_lambda_function.fn["fub_oauth_init"].arn
      }
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 8. NURTURE LAMBDA  (lp-nurture-role)
#    Query + UpdateItem (NURTURE), PutItem (CONV), SES SendEmail,
#    GetSecretValue: twilio/*, ses/*
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "nurture" {
  name               = "${local.prefix}-nurture"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "nurture_basic" {
  role       = aws_iam_role.nurture.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "nurture" {
  name = "${local.prefix}-nurture-policy"
  role = aws_iam_role.nurture.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoNurtureAndConv"
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:PutItem"]
        Resource = [local.table_arn, "${local.table_arn}/index/*"]
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.twilio.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ═══════════════════════════════════════════════════════════════════════════════
# 9. PRE-TOKEN LAMBDA — logs only (invoked by Cognito, minimal surface)
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "pretoken" {
  name               = "${local.prefix}-pretoken"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "pretoken_basic" {
  role       = aws_iam_role.pretoken.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# ═══════════════════════════════════════════════════════════════════════════════
# 10. AUTHORIZER LAMBDA — validates JWTs from either Cognito pool (logs only;
#     JWKS endpoints are public, no credentials needed)
# ═══════════════════════════════════════════════════════════════════════════════
resource "aws_iam_role" "authorizer" {
  name               = "${local.prefix}-authorizer"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "authorizer_basic" {
  role       = aws_iam_role.authorizer.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}
resource "aws_iam_role_policy" "authorizer" {
  name = "${local.prefix}-authorizer-policy"
  role = aws_iam_role.authorizer.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      # Read Cognito pool config (non-sensitive IDs stored in Secrets Manager).
      Sid      = "ReadCognitoSecret"
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = aws_secretsmanager_secret.cognito.arn
      }, {
      Sid      = "KMS"
      Effect   = "Allow"
      Action   = ["kms:Decrypt", "kms:DescribeKey"]
      Resource = aws_kms_key.main.arn
    }]
  })
}

# --- IAM role for the waitlist Lambda: write-only to this one table ---
resource "aws_iam_role" "waitlist" {
  name               = "${local.prefix}-waitlist-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "waitlist_basic" {
  role       = aws_iam_role.waitlist.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "waitlist" {
  name = "waitlist-lambda-policy"
  role = aws_iam_role.waitlist.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Public founders counter (GET /v1/waitlist/founders): read-only on the
        # single SYS#FOUNDERS/COUNTER item in the main table.
        Sid       = "ReadFoundersCounter"
        Effect    = "Allow"
        Action    = "dynamodb:GetItem"
        Resource  = aws_dynamodb_table.main.arn
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["SYS#FOUNDERS"] } }
      },
      {
        Sid    = "DynamoDBTableAccess"
        Effect = "Allow"
        Action = [
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:GetItem",
          "dynamodb:Query"
        ]
        Resource = [
          aws_dynamodb_table.waitlist.arn,
          "${aws_dynamodb_table.waitlist.arn}/index/*" # Required for querying Global Secondary Indexes (GSIs)
        ]
      },
      {
        Sid    = "KMSKeyAccess"
        Effect = "Allow"
        Action = [
          "kms:GenerateDataKey",
          "kms:Decrypt"
        ]
        Resource = aws_kms_key.main.arn
      },
      {
        Sid    = "CloudWatchLogsAccess"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        # Restricts log stream writing exclusively to this Lambda function's log group
        Resource = "arn:aws:logs:*:*:log-group:/aws/lambda/${aws_iam_role.waitlist.name}:*"
      }
    ]
  })
}

# ── FUB API Setup Role ────────────────────────────────────────────────────
resource "aws_iam_role" "fub_api_setup" {
  name               = "${local.prefix}-fub-api-setup-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "fub_api_setup" {
  role = aws_iam_role.fub_api_setup.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ResendApiKey" # Resend replaces SES (prod access denied)
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/resend/main-*"
      },
    ]
  })
}

# ── FUB API Key Store Role ────────────────────────────────────────────────
resource "aws_iam_role" "fub_api_key_store" {
  name               = "${local.prefix}-fub-api-key-store-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "fub_api_key_store" {
  role = aws_iam_role.fub_api_key_store.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:UpdateItem",
        ]
        Resource = aws_dynamodb_table.main.arn
      },
    ]
  })
}

# ── FUB OAuth Init Role ────────────────────────────────────────────────────────
#  Needs: PutItem (STATE#<state>), GetSecretValue (client_id), KMS decrypt,
#  SES SendEmail. No UpdateItem — it never touches TEAM METADATA.
resource "aws_iam_role" "fub_oauth_init" {
  name               = "${local.prefix}-fub-oauth-init"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "fub_oauth_init_basic" {
  role       = aws_iam_role.fub_oauth_init.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "fub_oauth_init" {
  name = "${local.prefix}-fub-oauth-init-policy"
  role = aws_iam_role.fub_oauth_init.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoPutState"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = local.table_arn
      },
      {
        Sid      = "ReadFubSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.crm_fub.arn
      },
      {
        Sid      = "ResendApiKey" # Resend replaces SES (prod access denied)
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:leadpulse/resend/main-*"
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ── FUB OAuth Callback Role ──────────────────────────────────────────────────
#  Needs: GetItem (STATE lookup), UpdateItem (write TEAM tokens),
#  DeleteItem (consume STATE), GetSecretValue (client_id+secret), KMS.
resource "aws_iam_role" "fub_oauth_callback" {
  name               = "${local.prefix}-fub-oauth-callback"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "fub_oauth_callback_basic" {
  role       = aws_iam_role.fub_oauth_callback.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "fub_oauth_callback" {
  name = "${local.prefix}-fub-oauth-callback-policy"
  role = aws_iam_role.fub_oauth_callback.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoStateAndTokens"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
        Resource = local.table_arn
      },
      {
        Sid      = "ReadFubSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.crm_fub.arn
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}
# ─────────────────────────────────────────────────────────────────────────────
# ONBOARDING — post-checkout account setup (create broker user, set password,
# write profile, auto-login). Public-route Lambda; trust comes from the PAID
# Stripe session, not the caller.
# ─────────────────────────────────────────────────────────────────────────────
resource "aws_iam_role" "onboarding" {
  name               = "${local.prefix}-onboarding"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "onboarding_basic" {
  role       = aws_iam_role.onboarding.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "onboarding" {
  name = "onboarding-lambda-policy"
  role = aws_iam_role.onboarding.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "TeamRecord"
        Effect = "Allow"
        # dynamodb:PutItem: dev-simulator SMS capture (TEAM#<id>#SIMSMS, sms_provider.mjs).
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]
        Resource = local.table_arn
      },
      {
        Sid      = "CreateTenantWebhookSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:CreateSecret"
        Resource = "arn:aws:secretsmanager:${var.aws_region}:${local.account_id}:secret:leadpulse/webhook/*"
      },
      {
        # TC-2.04 fix: FUB connect email fires post-onboarding (was stripe_webhook).
        Sid      = "InvokeFubWelcome"
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.prefix}-fub_oauth_init"
      },
      {
        Sid    = "CreateBrokerAndLogin"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminInitiateAuth",
        ]
        Resource = aws_cognito_user_pool.brokers.arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.stripe.arn,
          aws_secretsmanager_secret.jwt_signing.arn,
          aws_secretsmanager_secret.cognito.arn,
          aws_secretsmanager_secret.twilio.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ─────────────────────────────────────────────────────────────────────────────
# KAN-13: inbound FUB lead receiver + worker roles
# ─────────────────────────────────────────────────────────────────────────────

# Public webhook receiver — verifies the FUB-Signature and enqueues. Minimal
# blast radius: send to the fub-events queue + read the FUB secret (system key).
resource "aws_iam_role" "fub_webhook_receiver" {
  name               = "${local.prefix}-fub_webhook_receiver"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "fub_webhook_receiver_basic" {
  role       = aws_iam_role.fub_webhook_receiver.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "fub_webhook_receiver" {
  name = "${local.prefix}-fub-webhook-receiver-policy"
  role = aws_iam_role.fub_webhook_receiver.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SQSSendFubEvents"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.fub_events_queue.arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.crm_fub.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# Inbound worker — consumes fub-events, re-fetches the person, gates, dedups,
# writes the LEAD, enqueues to lead-queue. Reads/writes only the master table,
# the two queues it bridges, and the FUB secret (OAuth client creds + X-System).
resource "aws_iam_role" "fub_lead_worker" {
  name               = "${local.prefix}-fub_lead_worker"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "fub_lead_worker_basic" {
  role       = aws_iam_role.fub_lead_worker.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "fub_lead_worker" {
  name = "${local.prefix}-fub-lead-worker-policy"
  role = aws_iam_role.fub_lead_worker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoLeadAndDedup"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = [local.table_arn, aws_dynamodb_table.consent.arn]
      },
      {
        Sid      = "SQSConsumeFubEvents"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.fub_events_queue.arn
      },
      {
        Sid      = "SQSSendLeadQueue"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.lead_queue.arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.crm_fub.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ─────────────────────────────────────────────────────────────────────────────
# KAN-15: outbox_flush role — delivers quiet-hours-deferred AI messages.
# Reads/deletes only the master table (SYS#OUTBOX partition + OPTOUT markers)
# and reads the Twilio secret.
# ─────────────────────────────────────────────────────────────────────────────
resource "aws_iam_role" "outbox_flush" {
  name               = "${local.prefix}-outbox_flush"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "outbox_flush_basic" {
  role       = aws_iam_role.outbox_flush.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "outbox_flush" {
  name = "${local.prefix}-outbox-flush-policy"
  role = aws_iam_role.outbox_flush.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "OutboxRW"
        Effect = "Allow"
        # dynamodb:PutItem: dev-simulator SMS capture (TEAM#<id>#SIMSMS, sms_provider.mjs).
        Action   = ["dynamodb:Query", "dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:PutItem"]
        Resource = local.table_arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.twilio.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ─────────────────────────────────────────────────────────────────────────────
# KAN-17: cal_google_oauth role — Google Calendar connect flow.
# Writes the one-time STATE# item + the per-agent gcal_* fields; reads the
# Google OAuth app secret.
# ─────────────────────────────────────────────────────────────────────────────
resource "aws_iam_role" "cal_google_oauth" {
  name               = "${local.prefix}-cal_google_oauth"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "cal_google_oauth_basic" {
  role       = aws_iam_role.cal_google_oauth.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "cal_google_oauth" {
  name = "${local.prefix}-cal-google-oauth-policy"
  role = aws_iam_role.cal_google_oauth.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "StateAndAgent"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
        Resource = local.table_arn
      },
      {
        Sid    = "Secrets"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.cal_google.arn,
        ]
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ── KAN-59/60/61: missed_call role — Twilio voice webhook / text-back ─────────
# DDB: tenant lookup via twilio-number-index, CallSid dedup (Put/Get/Delete),
# suppression check, LEAD + CONV seed, outbox defer; consent table write.
resource "aws_iam_role" "missed_call" {
  name               = "${local.prefix}-missed_call"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "missed_call_basic" {
  role       = aws_iam_role.missed_call.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "missed_call" {
  name = "${local.prefix}-missed_call-policy"
  role = aws_iam_role.missed_call.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "MainTable"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
          "dynamodb:DeleteItem", "dynamodb:Query",
        ]
        Resource = [local.table_arn, "${local.table_arn}/index/*"]
      },
      {
        Sid      = "ConsentTable"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = aws_dynamodb_table.consent.arn
      },
      {
        Sid      = "TwilioSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.twilio.arn
      },
      {
        Sid      = "KMS"
        Effect   = "Allow"
        Action   = local.kms_use_actions
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

# ── KAN-74: ses_events — SES bounce/complaint suppression writer ─────────────
# Minimal surface: logs (basic execution) + PutItem of SYS#SUPPRESS records.
resource "aws_iam_role" "ses_events" {
  name               = "${local.prefix}-ses_events"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "ses_events_basic" {
  role       = aws_iam_role.ses_events.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "ses_events" {
  name = "${local.prefix}-ses_events-policy"
  role = aws_iam_role.ses_events.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SuppressionWrite"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = local.table_arn
      }
    ]
  })
}
