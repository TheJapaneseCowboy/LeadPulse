# ─────────────────────────────────────────────────────────────────────────────
# route53.tf — Route 53 hosted zone, cert-validation records, apex and www aliases.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── ROUTE 53 HOSTED ZONE ─────────────────────────────────────────────────────
# Primary zone for appointmentturn.com. Redirect domains (robin, round) deleted.
resource "aws_route53_zone" "turn" {
  name = "appointmentturn.com"

  tags = {
    Name = "appointmentturn-zone"
  }
}

# ── ACM CERTIFICATE VALIDATION: DNS HANDSHAKE ────────────────────────────────
# Extracts validation CNAME records from ACM and creates them in Route 53.
# allow_overwrite = true adopts existing records if manually created.
resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.cert.domain_validation_options : dvo.domain_name => dvo
  }

  zone_id = aws_route53_zone.turn.zone_id
  name    = each.value.resource_record_name
  type    = each.value.resource_record_type
  records = [each.value.resource_record_value]
  ttl     = 60

  allow_overwrite = true
}

# ── ROUTE 53: APEX RECORD ────────────────────────────────────────────────────
# appointmentturn.com → CloudFront distribution
resource "aws_route53_record" "turn_apex" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "appointmentturn.com"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}

# ── ROUTE 53: WWW RECORD ─────────────────────────────────────────────────────
# www.appointmentturn.com → CloudFront distribution
resource "aws_route53_record" "turn_www" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "www.appointmentturn.com"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}
