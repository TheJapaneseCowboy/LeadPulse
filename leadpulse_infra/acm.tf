# ─────────────────────────────────────────────────────────────────────────────
# acm.tf — ACM certificate for appointmentturn.com (+ SANs) and DNS validation waiter.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── ACM CERTIFICATE (US-EAST-1 REQUIRED FOR CLOUDFRONT) ─────────────────────
# Covers: appointmentturn.com, www.appointmentturn.com, app.appointmentturn.com, api.appointmentturn.com
resource "aws_acm_certificate" "cert" {
  provider          = aws.us_east_1
  domain_name       = local.cert_sans[0] # prod: appointmentturn.com ; staging: staging.appointmentturn.com
  validation_method = "DNS"

  # Env-derived SANs (environments.tf). prod resolves to the original 4-SAN set
  # verbatim, so the cert is not replaced; staging covers only its own hosts.
  subject_alternative_names = local.cert_sans

  lifecycle { create_before_destroy = true }

  tags = {
    Name = "appointmentturn-main-cert" # unchanged literal — keep prod plan zero-diff
  }
}

# Waiter: forces Terraform to wait until certificate validation completes
resource "aws_acm_certificate_validation" "cert" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.cert.arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}
