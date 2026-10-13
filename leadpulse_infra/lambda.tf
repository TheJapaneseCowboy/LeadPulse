

locals {
  functions = {
    ingest            = { role = aws_iam_role.ingest.arn, timeout = 15, memory = 256, description = "TCPA gate, HMAC validation, dedup, enqueue to lead-queue.", env = { CONSENT_TABLE = aws_dynamodb_table.consent.name } }
    ai                = { role = aws_iam_role.ai.arn, timeout = 240, memory = 512, description = "Claude qualification, Twilio SMS, Cal.com booking, routing trigger.", env = { SECRET_CAL_GOOGLE = aws_secretsmanager_secret.cal_google.arn, SECRET_RESEND = "leadpulse/resend/main" } } # KAN-67 / KAN-74
    routing           = { role = aws_iam_role.routing.arn, timeout = 30, memory = 256, description = "LPP engine: eligible pool, pointer, agent dispatch, escalation timer." }
    escalation        = { role = aws_iam_role.escalation.arn, timeout = 30, memory = 256, description = "3-min timeout check: LPP penalty, failover blast, ghost-snatch check." }
    crm_sync          = { role = aws_iam_role.crm_sync.arn, timeout = 60, memory = 256, description = "CRM adapter: Follow Up Boss, Sierra, kvCORE." }
    dashboard         = { role = aws_iam_role.dashboard.arn, timeout = 60, memory = 256, description = "JWT-protected API. Assumes tenant-scoped role per request. Also the 15-min A2P registration poller.", env = { SECRET_GA4 = "${local.secret_ns}/ga4/main", ARCHIVE_BUCKET = aws_s3_bucket.lead_archive.bucket, BILLING_CLEANUP_QUEUE_URL = aws_sqs_queue.billing_cleanup.url, TWILIO_VOICE_WEBHOOK_URL = "${local.api_base_url}/v1/webhook/twilio/voice", SECRET_RESEND = "leadpulse/resend/main" } } # SECRET_RESEND: registration approved / lead texting active / action-needed e-mails (dashboard/mailer.mjs)
    stripe_webhook    = { role = aws_iam_role.stripe_webhook.arn, timeout = 15, memory = 256, description = "Stripe webhook: updates subscription_status in DynamoDB.", env = { SECRET_GA4 = "${local.secret_ns}/ga4/main", FUNCTION_PREFIX = local.prefix, TWILIO_VOICE_WEBHOOK_URL = "${local.api_base_url}/v1/webhook/twilio/voice" } }                                                                                                                                                                   # voice URL: KAN-60
    nurture           = { role = aws_iam_role.nurture.arn, timeout = 300, memory = 256, description = "Hourly drip sweep: TCPA quiet-hours check, send, advance sequence." }
    pretoken          = { role = aws_iam_role.pretoken.arn, timeout = 5, memory = 128, description = "Cognito pre-token-gen V2: injects tenant_id + role into access token." }
    authorizer        = { role = aws_iam_role.authorizer.arn, timeout = 10, memory = 256, description = "Lambda authorizer: validates JWT from either Cognito pool, extracts claims." }
    waitlist          = { role = aws_iam_role.waitlist.arn, timeout = 10, memory = 256, description = "Stores waitlist / SMS opt-in contacts", env = { TABLE_NAME = aws_dynamodb_table.waitlist.name, MAIN_TABLE = aws_dynamodb_table.main.name, CHECKOUT_PAUSED = tostring(var.checkout_paused) } }
    checkout          = { role = aws_iam_role.checkout.arn, timeout = 15, memory = 256, description = "Creates Stripe Checkout sessions", env = { SECRET_GA4 = "${local.secret_ns}/ga4/main", SECRET_STRIPE_PRICES = "${local.secret_ns}/stripe/prices", CHECKOUT_PAUSED = tostring(var.checkout_paused) } }
    onboarding        = { role = aws_iam_role.onboarding.arn, timeout = 15, memory = 256, description = "Post-checkout account setup: create broker user, set password, auto-login.", env = { SECRET_GA4 = "${local.secret_ns}/ga4/main" } }
    fub_api_setup     = { role = aws_iam_role.fub_api_setup.arn, timeout = 30, memory = 256, description = "Send FUB API key setup email after checkout", env = { TABLE_NAME = aws_dynamodb_table.main.name } }
    fub_api_key_store = { role = aws_iam_role.fub_api_key_store.arn, timeout = 10, memory = 256, description = "Dashboard endpoint: store FUB API key in DynamoDB", env = { TABLE_NAME = aws_dynamodb_table.main.name } }
    # env URLs derived from locals (environments.tf): prod resolves to the exact
    # original literals (zero-diff); staging gets api.staging./staging. URLs.
    fub_oauth_init     = { role = aws_iam_role.fub_oauth_init.arn, timeout = 15, memory = 256, description = "Sends OAuth-first FUB welcome email; mints opaque CSRF state with TTL.", env = { FUB_OAUTH_REDIRECT_URI = local.fub_redirect_uri } }
    fub_oauth_callback = { role = aws_iam_role.fub_oauth_callback.arn, timeout = 15, memory = 256, description = "FUB OAuth redirect handler: validates state, exchanges auth_code, stores tokens.", env = { SECRET_GA4 = "${local.secret_ns}/ga4/main", FUB_OAUTH_REDIRECT_URI = local.fub_redirect_uri, DASHBOARD_URL = local.dashboard_url } }
    presignup_link     = { role = aws_iam_role.presignup_link.arn, timeout = 10, memory = 256, description = "Cognito pre-sign-up: links Google identity to native broker; blocks non-customers." }
    session_exchange   = { role = aws_iam_role.session_exchange.arn, timeout = 10, memory = 256, description = "Exchanges Cognito OAuth code for an httpOnly session cookie." }

    # KAN-13 — inbound FUB lead receiver (public webhook) + async worker.
    fub_webhook_receiver = { role = aws_iam_role.fub_webhook_receiver.arn, timeout = 15, memory = 256, description = "Public FUB webhook receiver: verifies FUB-Signature, enqueues event to fub-events queue.", env = { FUB_EVENTS_QUEUE_URL = aws_sqs_queue.fub_events_queue.url, FUB_WEBHOOK_EVENTS = "peopleCreated,peopleUpdated,textMessagesCreated" } }
    fub_lead_worker      = { role = aws_iam_role.fub_lead_worker.arn, timeout = 60, memory = 256, description = "FUB inbound worker: re-fetch person, provenance/tag gate, dedup, normalize, enqueue to lead-queue.", env = { CONSENT_TABLE = aws_dynamodb_table.consent.name } }

    # KAN-15 — flush quiet-hours-deferred AI messages (EventBridge every 10 min).
    outbox_flush = { src = "lambda_src/conversation/outbox_flush", role = aws_iam_role.outbox_flush.arn, timeout = 60, memory = 256, description = "Sends quiet-hours-deferred AI messages from SYS#OUTBOX once due (~08:05 local)." }

    # KAN-17 — Google Calendar OAuth connect (start + callback); reads agent tz.
    cal_google_oauth = { src = "lambda_src/calendar/oauth", role = aws_iam_role.cal_google_oauth.arn, timeout = 15, memory = 256, description = "Google Calendar OAuth: mint state, exchange code, read calendar timeZone, store per-agent.", env = { GCAL_REDIRECT_URI = local.gcal_redirect_uri, DASHBOARD_URL = local.dashboard_url, SECRET_CAL_GOOGLE = aws_secretsmanager_secret.cal_google.arn } }

    # KAN-69 — DynamoDB stream → S3 lead archive (permanence behind the 180-day hot window).
    archiver = { role = aws_iam_role.archiver.arn, timeout = 60, memory = 256, description = "Archives LEAD/CONV/OPTOUT stream events to the S3 lead archive (KAN-69).", env = { ARCHIVE_BUCKET = aws_s3_bucket.lead_archive.bucket } }

    # Guaranteed Stripe cancellation on account delete (retry consumer + DLQ).
    billing_cleanup = { role = aws_iam_role.billing_cleanup.arn, timeout = 30, memory = 128, description = "Retries Stripe subscription cancellation from the billing-cleanup queue until confirmed." }

    # KAN-59/60/61 — Twilio voice webhook: missed-call classification + compliant text-back.
    missed_call = { role = aws_iam_role.missed_call.arn, timeout = 15, memory = 256, description = "Missed-call text-back: TwiML greeting, dedup, suppression/quiet-hours, consent record, lead + conv seed.", env = { CONSENT_TABLE = aws_dynamodb_table.consent.name } }

    # KAN-74 — SES bounce/complaint suppression writer (SNS-triggered; wiring prod-gated in ses.tf).
    ses_events = { role = aws_iam_role.ses_events.arn, timeout = 30, memory = 128, description = "SES bounce/complaint events -> permanent SYS#SUPPRESS records (never mail again)." }
  }


  # Non-sensitive config in env vars is fine per Security Spec Law 3.
  # All secrets (API keys) are fetched from Secrets Manager at cold start.
  common_env = merge({
    ENVIRONMENT          = var.environment
    REGION               = local.region
    TABLE_NAME           = aws_dynamodb_table.main.name
    LEAD_QUEUE_URL       = aws_sqs_queue.lead_queue.url
    ESCALATION_QUEUE_URL = aws_sqs_queue.escalation_queue.url
    # D-2: inbound-SMS webhook the stripe_webhook Lambda sets on a newly provisioned
    # Twilio number. Env-correct (api.appointmentturn.com / api.dev.appointmentturn.com).
    TWILIO_INBOUND_WEBHOOK_URL = "${local.api_base_url}/v1/webhook/twilio"
    ANTHROPIC_MODEL_QUALIFY    = var.anthropic_model_qualify
    ANTHROPIC_MODEL_COMPLEX    = var.anthropic_model_complex
    SES_FROM_ADDRESS           = var.ses_from_address
    TENANT_ROLE_ARN            = aws_iam_role.tenant_data.arn
    # BROKER_ISSUER and AGENT_ISSUER are intentionally omitted here.
    # The authorizer Lambda reads them at cold start from SECRET_COGNITO
    # (leadpulse/cognito/main), which avoids a dependency cycle:
    # Cognito pool → pretoken Lambda → common_env → pool IDs → Cognito pool.

    # Secret ARNs (not the secrets themselves — fetched at runtime).
    SECRET_TWILIO     = aws_secretsmanager_secret.twilio.arn
    SECRET_ANTHROPIC  = aws_secretsmanager_secret.anthropic.arn
    SECRET_STRIPE     = aws_secretsmanager_secret.stripe.arn
    SECRET_CRM_FUB    = aws_secretsmanager_secret.crm_fub.arn
    SECRET_CRM_SIERRA = aws_secretsmanager_secret.crm_sierra.arn
    SECRET_JWT        = aws_secretsmanager_secret.jwt_signing.arn
    SECRET_COGNITO    = aws_secretsmanager_secret.cognito.arn
    },
    # Non-prod environments get explicit public base URLs so claim/redirect links
    # are env-correct once the application code reads them (APP_BASE_URL etc.).
    # prod is intentionally omitted — its Lambda code defaults already point at the
    # prod hosts — so the prod Lambda environment stays byte-identical (zero-diff).
    local.is_canonical ? {} : {
      APP_BASE_URL       = local.app_base_url
      API_BASE_URL       = local.api_base_url
      DASHBOARD_URL      = local.dashboard_url
      MARKETING_BASE_URL = "https://${local.site_host}"
      AUTH_BASE_URL      = "https://${local.auth_host}"
  })
}
# 1. Automate npm install for all functions defined in local.functions
resource "null_resource" "install_dependencies" {
  for_each = local.functions

  triggers = {
    # `src` decouples the on-disk folder from the function NAME (each.key): a
    # function can be relocated (e.g. into a domain subfolder) by setting `src`
    # in local.functions WITHOUT renaming the Lambda — no destroy/recreate.
    # Unset → defaults to the historical flat path, so every existing function
    # resolves byte-identically and produces ZERO plan diff.
    package_json = filesha1("${path.module}/${try(each.value.src, "lambda_src/${each.key}")}/package.json")

    # ALWAYS run. The sha-only trigger shipped dependency-less zips: on a fresh
    # clone with an unchanged package.json, Terraform skipped npm install and
    # archive_file zipped source without node_modules — every lambda importing
    # a non-runtime package (stripe, twilio) crashed at import
    # (ERR_MODULE_NOT_FOUND, seen on dev checkout 2026-08-05). npm install is
    # idempotent and near-instant when node_modules is already current.
    always = timestamp()
  }

  provisioner "local-exec" {
    command = "cd ${path.module}/${try(each.value.src, "lambda_src/${each.key}")} && npm install --omit=dev --no-audit --no-fund"
  }
}

# 2. Archive all functions defined in local.functions
data "archive_file" "fn" {
  for_each    = local.functions
  type        = "zip"
  source_dir  = "${path.module}/${try(each.value.src, "lambda_src/${each.key}")}"
  output_path = "${path.module}/.build/${each.key}.zip"

  depends_on = [null_resource.install_dependencies]
}

# 3. Create all functions defined in local.functions
resource "aws_lambda_function" "fn" {
  for_each         = local.functions
  function_name    = "${local.prefix}-${each.key}"
  description      = each.value.description
  role             = each.value.role
  runtime          = var.lambda_runtime
  handler          = "index.handler"
  filename         = data.archive_file.fn[each.key].output_path
  source_code_hash = data.archive_file.fn[each.key].output_base64sha256
  timeout          = each.value.timeout
  memory_size      = each.value.memory

  # Encrypt environment variables with the project CMK (Security Spec §10).
  # The execution roles are granted kms:Decrypt on this key (iam.tf + kms.tf),
  # and the live waitlist function was already switched to this key out-of-band;
  # declaring it here keeps that fix and prevents apply from reverting to the
  # default aws/lambda key (which the roles cannot decrypt → cold-start failure).
  kms_key_arn = aws_kms_key.main.arn

  environment {
    # This merges common variables AND the Account ID,
    # then adds any function-specific overrides (like waitlist table).
    variables = merge(
      local.common_env,
      { AWS_ACCOUNT_ID = data.aws_caller_identity.current.account_id },
      try(each.value.env, {})
    )
  }

  depends_on = [aws_cloudwatch_log_group.fn]
}

# CloudWatch log groups — 30-day retention (Security Spec §10).
# CMK omitted: logs service needs a separate key policy with kms:Encrypt*
# that causes a circular dependency. All log content is PII-masked (Law 7)
# so AWS-managed default encryption is acceptable.
resource "aws_cloudwatch_log_group" "fn" {
  for_each          = local.functions
  name              = "/aws/lambda/${local.prefix}-${each.key}"
  retention_in_days = var.lambda_log_retention_days
}

# ── AI Lambda reads from the primary lead queue ────────────────────────────────
resource "aws_lambda_event_source_mapping" "ai_sqs" {
  event_source_arn                   = aws_sqs_queue.lead_queue.arn
  function_name                      = aws_lambda_function.fn["ai"].arn
  batch_size                         = 5
  maximum_batching_window_in_seconds = 10
  function_response_types            = ["ReportBatchItemFailures"]
}

# ── Escalation Lambda reads from the escalation queue ────────────────────────
resource "aws_lambda_event_source_mapping" "escalation_sqs" {
  event_source_arn        = aws_sqs_queue.escalation_queue.arn
  function_name           = aws_lambda_function.fn["escalation"].arn
  batch_size              = 1 # process one escalation at a time
  function_response_types = ["ReportBatchItemFailures"]
}

# ── FUB lead worker reads from the fub-events queue (KAN-13) ──────────────────
resource "aws_lambda_event_source_mapping" "fub_lead_worker_sqs" {
  event_source_arn                   = aws_sqs_queue.fub_events_queue.arn
  function_name                      = aws_lambda_function.fn["fub_lead_worker"].arn
  batch_size                         = 5
  maximum_batching_window_in_seconds = 5
  function_response_types            = ["ReportBatchItemFailures"]
}
