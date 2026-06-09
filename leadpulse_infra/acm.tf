# ─────────────────────────────────────────────────────────────────────────────
# acm.tf — ACM certificate for appointmentturn.com (+ SANs) and DNS validation waiter.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── ACM CERTIFICATE (US-EAST-1 REQUIRED FOR CLOUDFRONT) ─────────────────────
# Covers: appointmentturn.com, www.appointmentturn.com, app.appointmentturn.com, api.appointmentturn.com
resource "aws_acm_certificate" "cert" {
  provider          = aws.us_east_1
  domain_name       = "appointmentturn.com"
  validation_method = "DNS"

  subject_alternative_names = [
    "appointmentturn.com",
    "www.appointmentturn.com",
    "app.appointmentturn.com",
    "api.appointmentturn.com",
  ]

  lifecycle { create_before_destroy = true }

  tags = {
    Name = "appointmentturn-main-cert"
  }
}

# Waiter: forces Terraform to wait until certificate validation completes
resource "aws_acm_certificate_validation" "cert" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.cert.arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}
