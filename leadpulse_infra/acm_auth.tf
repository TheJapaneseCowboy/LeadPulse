# =============================================================================
# acm_auth.tf — DEDICATED certificate for the Cognito custom auth domain.
#
# WHY A SEPARATE CERT (not an expansion of the live cert):
#   ACM certificates are immutable — you cannot add a SAN to an issued cert.
#   "Expanding" the live cert (b839c4c0-...) would mean reissuing it and
#   re-pointing your marketing CloudFront, dashboard CloudFront, and API
#   Gateway custom domain at the replacement — the exact window where live
#   traffic can break. This dedicated cert is consumed ONLY by the Cognito
#   custom domain. The traffic-serving cert is never touched.
#
#   ACM public certs are free regardless of how many you hold.
# =============================================================================

resource "aws_acm_certificate" "auth" {
  domain_name       = local.auth_host          # prod: auth.appointmentturn.com ; staging: auth.staging.appointmentturn.com
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Project = var.project
    Env     = var.environment
    Purpose = "cognito-managed-login"
  }
}

# DNS validation record (Route 53). Additive — creates one CNAME.
resource "aws_route53_record" "auth_cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.auth.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      record = dvo.resource_record_value
      type   = dvo.resource_record_type
    }
  }

  zone_id         = local.zone_id               # managed zone in prod; data lookup in staging
  name            = each.value.name
  type            = each.value.type
  records         = [each.value.record]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "auth" {
  certificate_arn         = aws_acm_certificate.auth.arn
  validation_record_fqdns = [for r in aws_route53_record.auth_cert_validation : r.fqdn]
}
