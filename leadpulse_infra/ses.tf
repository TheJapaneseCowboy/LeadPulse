# ─────────────────────────────────────────────────────────────────────────────
# SES — email domain identity. Skipped if ses_domain variable is left empty.
# After apply, add the DKIM CNAME records printed in outputs to your DNS.
# Master Doc §14: SES for $0.10/1,000 emails; first 62k free.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_ses_domain_identity" "main" {
  count  = local.ses_enabled ? 1 : 0
  domain = var.ses_domain
}

resource "aws_ses_domain_dkim" "main" {
  count  = local.ses_enabled ? 1 : 0
  domain = aws_ses_domain_identity.main[0].domain
}

# SES configuration set — enables event publishing to CloudWatch.
resource "aws_ses_configuration_set" "main" {
  count = local.ses_enabled ? 1 : 0
  name  = "${local.prefix}-ses"
}

resource "aws_ses_event_destination" "cloudwatch" {
  count                  = local.ses_enabled ? 1 : 0
  name                   = "${local.prefix}-ses-cw"
  configuration_set_name = aws_ses_configuration_set.main[0].name
  enabled                = true
  matching_types         = ["bounce", "complaint", "delivery"]

  cloudwatch_destination {
    default_value  = "0"
    dimension_name = "MessageTag"
    value_source   = "messageTag"
  }
}
