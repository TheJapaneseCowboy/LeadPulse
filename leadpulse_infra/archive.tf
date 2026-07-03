# ─────────────────────────────────────────────────────────────────────────────
# archive.tf — KAN-69: permanent S3 lead archive behind the 180-day hot window.
#
# DynamoDB TTL bounds the HOT window only. The main table's stream feeds the
# archiver Lambda, which persists LEAD / CONV / OPTOUT items to this bucket:
#   INSERT/MODIFY        → latest state written (deterministic key, idempotent)
#   REMOVE by TTL        → final state written with archive_reason=ttl_expiry
#   REMOVE by user/purge → skipped (account_purge sweeps the tenant's prefix)
#
# Layout: archive/<team_id>/leads/<phone>.json
#         archive/<team_id>/conversations/<phone>/<ts>.json
#         archive/<team_id>/optouts/<phone>.json
# The dashboard Archive tab reads this via GET /v1/leads/archive*; the future
# CRM and un-archive flow read the same layout.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "lead_archive" {
  bucket = "${local.prefix}-lead-archive"
}

resource "aws_s3_bucket_versioning" "lead_archive" {
  bucket = aws_s3_bucket.lead_archive.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "lead_archive" {
  bucket = aws_s3_bucket.lead_archive.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.main.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "lead_archive" {
  bucket                  = aws_s3_bucket.lead_archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ── Archiver IAM ──────────────────────────────────────────────────────────────
resource "aws_iam_role" "archiver" {
  name               = "${local.prefix}-archiver"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "archiver_basic" {
  role       = aws_iam_role.archiver.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "archiver" {
  name = "${local.prefix}-archiver-policy"
  role = aws_iam_role.archiver.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadMainTableStream"
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams",
        ]
        Resource = aws_dynamodb_table.main.stream_arn
      },
      {
        # Stream records of a CMK-encrypted table require decrypt on the CMK.
        Sid      = "DecryptStream"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = aws_kms_key.main.arn
      },
      {
        Sid      = "WriteArchive"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "${aws_s3_bucket.lead_archive.arn}/archive/*"
      },
      {
        Sid      = "SendToDlq"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.archiver_dlq.arn
      },
    ]
  })
}

# ── Stream wiring: main table → archiver, failures → DLQ ─────────────────────
resource "aws_sqs_queue" "archiver_dlq" {
  name                      = "${local.prefix}-archiver-dlq"
  message_retention_seconds = 1209600 # 14 days to investigate — archive loss is silent otherwise
  kms_master_key_id         = aws_kms_key.main.arn
}

resource "aws_lambda_event_source_mapping" "archiver_stream" {
  event_source_arn                   = aws_dynamodb_table.main.stream_arn
  function_name                      = aws_lambda_function.fn["archiver"].arn
  starting_position                  = "LATEST"
  batch_size                         = 100
  maximum_batching_window_in_seconds = 10
  maximum_retry_attempts             = 8
  bisect_batch_on_function_error     = true
  function_response_types            = ["ReportBatchItemFailures"]

  destination_config {
    on_failure {
      destination_arn = aws_sqs_queue.archiver_dlq.arn
    }
  }
}

# ── Alarms — a silent archiver defeats the entire purpose (KAN-69 AC) ────────
resource "aws_cloudwatch_metric_alarm" "archiver_dlq" {
  alarm_name          = "${local.prefix}-archiver-dlq-depth"
  alarm_description   = "KAN-69: stream records failed archiving after retries — archive is losing data. Replay from DLQ after fixing."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.archiver_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "archiver_iterator_age" {
  alarm_name          = "${local.prefix}-archiver-iterator-age"
  alarm_description   = "KAN-69: archiver is falling behind the stream (records expire from the stream after 24h — sustained lag risks permanent archive gaps)."
  namespace           = "AWS/Lambda"
  metric_name         = "IteratorAge"
  dimensions          = { FunctionName = aws_lambda_function.fn["archiver"].function_name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 3600000 # 1 hour, in ms
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
