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

# api.appointmentturn.com → API Gateway v2 regional custom domain
resource "aws_route53_record" "turn_api" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "api.appointmentturn.com"
  type    = "A"

  alias {
    name                   = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
    zone_id                = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].hosted_zone_id
    evaluate_target_health = false
  }
}

# ─────────────────────────────────────────────────────────────────────────────
# EMAIL AUTHENTICATION — iCloud (mailbox) + Amazon SES (transactional sending)
# ─────────────────────────────────────────────────────────────────────────────

# ── iCLOUD MX (mailbox hosting) ──────────────────────────────────────────────
resource "aws_route53_record" "icloud_mx" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "appointmentturn.com"
  type    = "MX"
  ttl     = 300
  records = [
    "10 mx01.mail.icloud.com.",
    "10 mx02.mail.icloud.com.",
  ]
}

# ── iCLOUD DOMAIN VERIFICATION ───────────────────────────────────────────────
# Apple's ownership-verification token. Lives alongside SPF in the apex TXT set.
# NOTE: combined with SPF below into a single apex TXT resource — see spf_apex.
# (Apple's apple-domain token and the SPF string can coexist as two strings in
#  the same TXT record set, but SPF MUST remain the only v=spf1 string.)

# ── APEX TXT: SPF (merged iCloud + SES) + Apple verification ─────────────────
# Only ONE v=spf1 record allowed. Both senders merged into one include chain.
resource "aws_route53_record" "spf_apex" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "appointmentturn.com"
  type    = "TXT"
  ttl     = 300
  records = [
    "v=spf1 include:icloud.com include:amazonses.com ~all",
    "apple-domain=dQ2YDFqSacL2xzyy",
  ]
}

# ── iCLOUD DKIM ──────────────────────────────────────────────────────────────
resource "aws_route53_record" "icloud_dkim" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "sig1._domainkey.appointmentturn.com"
  type    = "CNAME"
  ttl     = 300
  records = ["sig1.dkim.appointmentturn.com.at.icloudmailadmin.com."]
}

# ── SES DKIM (3 CNAME records) ───────────────────────────────────────────────
# From: aws ses verify-domain-dkim --domain appointmentturn.com
# ── SES DKIM (3 CNAME records) ───────────────────────────────────────────────
# From: aws ses get-identity-dkim-attributes --identities appointmentturn.com
locals {
  ses_dkim_tokens = [
    "4s2kcalcnlgyyh4zjqvszjg2wunxl4jx",
    "tjmu3pozfqg3egkl2iagsjyont4vheaw",
    "byxvrbmy3vvyitf5gc7o6dn72adfqhx5",
  ]
}

resource "aws_route53_record" "ses_dkim" {
  count   = length(local.ses_dkim_tokens)
  zone_id = aws_route53_zone.turn.zone_id
  name    = "${local.ses_dkim_tokens[count.index]}._domainkey.appointmentturn.com"
  type    = "CNAME"
  ttl     = 300
  records = ["${local.ses_dkim_tokens[count.index]}.dkim.amazonses.com"]
}

# ── DMARC ─────────────────────────────────────────────────────────────────────
# Start in monitoring mode (p=none). Tighten to quarantine/reject after you
# confirm aggregate reports show only legitimate iCloud + SES traffic.
resource "aws_route53_record" "dmarc" {
  zone_id = aws_route53_zone.turn.zone_id
  name    = "_dmarc.appointmentturn.com"
  type    = "TXT"
  ttl     = 300
  records = ["v=DMARC1; p=none; rua=mailto:support@appointmentturn.com"]
}

moved {
  from = aws_route53_record.api_custom_domain
  to   = aws_route53_record.turn_api
}