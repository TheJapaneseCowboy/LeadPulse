# ─────────────────────────────────────────────────────────────────────────────
# billing_cleanup.tf — guaranteed Stripe subscription cancellation.
#
# POST /v1/account/delete enqueues a durable cancellation intent BEFORE purging
# any data, and still attempts an immediate cancel. The billing_cleanup Lambda
# consumes intents and retries until Stripe confirms (idempotent — "already
# canceled"/404 count as done). After max receives the message lands in the
# alarmed DLQ. A customer who deleted their account can therefore never keep
# being billed because of a transient failure or a stale API key.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_sqs_queue" "billing_cleanup_dlq" {
  name                      = "${local.prefix}-billing-cleanup-dlq"
  message_retention_seconds = 1209600 # 14 days for a human to act
  kms_master_key_id         = aws_kms_key.main.arn
}

resource "aws_sqs_queue" "billing_cleanup" {
  name                       = "${local.prefix}-billing-cleanup"
  message_retention_seconds  = 1209600
  visibility_timeout_seconds = 300 # 5 min between attempts (lambda timeout 30s)
  kms_master_key_id          = aws_kms_key.main.arn

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.billing_cleanup_dlq.arn
    maxReceiveCount     = 12 # ~1h of retries before a human is paged
  })
}

resource "aws_iam_role" "billing_cleanup" {
  name               = "${local.prefix}-billing-cleanup"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "billing_cleanup_basic" {
  role       = aws_iam_role.billing_cleanup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "billing_cleanup" {
  name = "${local.prefix}-billing-cleanup-policy"
  role = aws_iam_role.billing_cleanup.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ConsumeQueue"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.billing_cleanup.arn
      },
      {
        Sid      = "StripeKey"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.stripe.arn
      },
      {
        # Monthly Twilio number-release sweep (eventbridge.tf number_release).
        Sid      = "TwilioKeyForNumberRelease"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.twilio.arn
      },
      {
        Sid      = "SweepTeamNumbers"
        Effect   = "Allow"
        Action   = ["dynamodb:Scan", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.main.arn
      },
      {
        Sid      = "Kms"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:DescribeKey"]
        Resource = aws_kms_key.main.arn
      },
    ]
  })
}

resource "aws_lambda_event_source_mapping" "billing_cleanup_sqs" {
  event_source_arn        = aws_sqs_queue.billing_cleanup.arn
  function_name           = aws_lambda_function.fn["billing_cleanup"].arn
  batch_size              = 5
  function_response_types = ["ReportBatchItemFailures"]
}

# Any message in the DLQ = a subscription that may STILL BE BILLING a deleted
# account after ~1h of retries. Page immediately.
resource "aws_cloudwatch_metric_alarm" "billing_cleanup_dlq" {
  alarm_name          = "${local.prefix}-billing-cleanup-dlq-depth"
  alarm_description   = "Stripe cancellation still failing after retries — a deleted account may still be billed. Fix (usually the Stripe key), then redrive."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.billing_cleanup_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}
