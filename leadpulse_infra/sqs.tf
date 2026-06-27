# ─────────────────────────────────────────────────────────────────────────────
# SQS — two processing queues + dead-letter queues (Security Spec §2 threat model)
#
# lead-queue:       Ingest Lambda → AI Lambda. Standard queue for reliability.
# escalation-queue: Routing Lambda → Escalation Lambda.
#                   Each message is sent with DelaySeconds=180 (3-minute timer)
#                   by the Routing Lambda at dispatch time (Master Doc §8 LPP).
# All queues encrypted with the CMK. Queue resource policies restrict to the
# specific Lambda execution role ARNs (Security Spec §2: SQS message tampering).
# ─────────────────────────────────────────────────────────────────────────────

# ── Lead queue DLQ ────────────────────────────────────────────────────────────
resource "aws_sqs_queue" "lead_dlq" {
  name                      = "${local.prefix}-lead-dlq"
  message_retention_seconds = 1209600 # 14 days
  kms_master_key_id         = aws_kms_key.main.id
}

# ── Lead queue (primary) ──────────────────────────────────────────────────────
resource "aws_sqs_queue" "lead_queue" {
  name                       = "${local.prefix}-lead-queue"
  visibility_timeout_seconds = 1500 # >= AI Lambda timeout
  message_retention_seconds  = 345600
  kms_master_key_id          = aws_kms_key.main.id

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.lead_dlq.arn
    maxReceiveCount     = 5
  })
}

# Resource policy: only the ingest Lambda may send; only the AI Lambda may read.
data "aws_iam_policy_document" "lead_queue_policy" {
  statement {
    sid     = "IngestCanSend"
    actions = ["sqs:SendMessage"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.ingest.arn]
    }
    resources = [aws_sqs_queue.lead_queue.arn]
  }

  statement {
    sid     = "AICanConsume"
    actions = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.ai.arn]
    }
    resources = [aws_sqs_queue.lead_queue.arn]
  }

  # KAN-13 — the inbound FUB worker also enrolls leads into the AI pipeline.
  statement {
    sid     = "FubWorkerCanSend"
    actions = ["sqs:SendMessage"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.fub_lead_worker.arn]
    }
    resources = [aws_sqs_queue.lead_queue.arn]
  }
}

resource "aws_sqs_queue_policy" "lead_queue" {
  queue_url = aws_sqs_queue.lead_queue.url
  policy    = data.aws_iam_policy_document.lead_queue_policy.json
}

# ── FUB inbound webhook events queue (KAN-13) ────────────────────────────────
# fub_webhook_receiver → fub_lead_worker. The receiver acks FUB fast (10s budget)
# and the worker does the re-fetch / gate / dedup / map. Throttling the worker's
# concurrency here keeps us under the FUB API rate limit on the re-fetch.
resource "aws_sqs_queue" "fub_events_dlq" {
  name                      = "${local.prefix}-fub-events-dlq"
  message_retention_seconds = 1209600 # 14 days
  kms_master_key_id         = aws_kms_key.main.id
}

resource "aws_sqs_queue" "fub_events_queue" {
  name                       = "${local.prefix}-fub-events-queue"
  visibility_timeout_seconds = 360 # >= 6x worker timeout (60s)
  message_retention_seconds  = 345600
  kms_master_key_id          = aws_kms_key.main.id

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.fub_events_dlq.arn
    maxReceiveCount     = 5
  })
}

# Resource policy: only the receiver may send; only the worker may consume.
data "aws_iam_policy_document" "fub_events_queue_policy" {
  statement {
    sid     = "ReceiverCanSend"
    actions = ["sqs:SendMessage"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.fub_webhook_receiver.arn]
    }
    resources = [aws_sqs_queue.fub_events_queue.arn]
  }

  statement {
    sid     = "WorkerCanConsume"
    actions = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.fub_lead_worker.arn]
    }
    resources = [aws_sqs_queue.fub_events_queue.arn]
  }
}

resource "aws_sqs_queue_policy" "fub_events_queue" {
  queue_url = aws_sqs_queue.fub_events_queue.url
  policy    = data.aws_iam_policy_document.fub_events_queue_policy.json
}

# ── Escalation queue DLQ ──────────────────────────────────────────────────────
resource "aws_sqs_queue" "escalation_dlq" {
  name                      = "${local.prefix}-escalation-dlq"
  message_retention_seconds = 1209600
  kms_master_key_id         = aws_kms_key.main.id
}

# ── Escalation queue ──────────────────────────────────────────────────────────
# The 3-minute delay is applied per-message (DelaySeconds=180) by the Routing
# Lambda, not on the queue itself, so other messages are unaffected.
resource "aws_sqs_queue" "escalation_queue" {
  name                       = "${local.prefix}-escalation-queue"
  visibility_timeout_seconds = 60
  message_retention_seconds  = 345600
  kms_master_key_id          = aws_kms_key.main.id

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.escalation_dlq.arn
    maxReceiveCount     = 3
  })
}

data "aws_iam_policy_document" "escalation_queue_policy" {
  statement {
    sid     = "CanSend"
    actions = ["sqs:SendMessage"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.ai.arn, aws_iam_role.routing.arn]
    }
    resources = [aws_sqs_queue.escalation_queue.arn]
  }

  statement {
    sid     = "EscalationCanConsume"
    actions = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.escalation.arn]
    }
    resources = [aws_sqs_queue.escalation_queue.arn]
  }
}

resource "aws_sqs_queue_policy" "escalation_queue" {
  queue_url = aws_sqs_queue.escalation_queue.url
  policy    = data.aws_iam_policy_document.escalation_queue_policy.json
}
