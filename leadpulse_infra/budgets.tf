# ─────────────────────────────────────────────────────────────────────────────
# budgets.tf — AWS Budgets cost-threshold alarms.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── AWS Budgets ($50 / $100 / $200 thresholds) ────────────────────────────────
# Budgets only created when alert_email is set — AWS requires at least one subscriber.
resource "aws_budgets_budget" "monthly" {
  for_each      = var.alert_email != "" ? toset([for t in var.budget_thresholds_usd : tostring(t)]) : toset([])
  name          = "${local.prefix}-budget-${each.value}usd"
  budget_type   = "COST"
  limit_amount  = each.value
  limit_unit    = "USD"
  time_unit     = "MONTHLY"

  dynamic "notification" {
    for_each = [{ type = "ACTUAL", threshold = 80 }, { type = "FORECASTED", threshold = 100 }]
    content {
      notification_type          = notification.value.type
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
