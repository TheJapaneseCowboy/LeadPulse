# ─────────────────────────────────────────────────────────────────────────────
# route53.tf — hosted zone, cert-validation records, apex/www/api aliases, email.
#
# MULTI-ENV (see environments.tf):
#   • The hosted ZONE and the apex EMAIL records (MX/SPF/DMARC/DKIM) are
#     account-global singletons → created ONLY by the environment that owns the
#     shared DNS (prod; local.manage_shared_dns = true). `moved` blocks migrate
#     the pre-existing prod state addresses into the count form with NO destroy.
#   • The apex + www aliases point at the marketing CloudFront, which is also
#     prod-only.
#   • The API alias + ACM validation records are created in EVERY environment,
#     writing into local.zone_id (the managed zone in prod, a data lookup in
#     staging) and using the env-derived hostnames from environments.tf.
# ─────────────────────────────────────────────────────────────────────────────

# ── ROUTE 53 HOSTED ZONE (shared, prod-owned) ────────────────────────────────
resource "aws_route53_zone" "turn" {
  count = local.manage_shared_dns ? 1 : 0
  name  = var.domain_root

  tags = {
    Name = "appointmentturn-zone"
  }
}

moved {
  from = aws_route53_zone.turn
  to   = aws_route53_zone.turn[0]
}

# ── ACM CERTIFICATE VALIDATION: DNS HANDSHAKE (every env) ────────────────────
resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.cert.domain_validation_options : dvo.domain_name => dvo
  }

  zone_id = local.zone_id
  name    = each.value.resource_record_name
  type    = each.value.resource_record_type
  records = [each.value.resource_record_value]
  ttl     = 60

  allow_overwrite = true
}

# ── APEX + WWW → marketing CloudFront (prod + any marketing-enabled env) ─────
# Writes the env-correct marketing host (prod: appointmentturn.com ; dev:
# dev.appointmentturn.com) into the shared zone. Distinct names per env, so a dev
# apply never touches prod's apex record.
resource "aws_route53_record" "turn_apex" {
  count   = local.marketing_enabled ? 1 : 0
  zone_id = local.zone_id
  name    = local.site_host
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site[0].domain_name
    zone_id                = aws_cloudfront_distribution.site[0].hosted_zone_id
    evaluate_target_health = false
  }
}

moved {
  from = aws_route53_record.turn_apex
  to   = aws_route53_record.turn_apex[0]
}

resource "aws_route53_record" "turn_www" {
  count   = local.marketing_enabled ? 1 : 0
  zone_id = local.zone_id
  name    = local.www_host
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.site[0].domain_name
    zone_id                = aws_cloudfront_distribution.site[0].hosted_zone_id
    evaluate_target_health = false
  }
}

moved {
  from = aws_route53_record.turn_www
  to   = aws_route53_record.turn_www[0]
}

# ── API custom domain alias (every env) ──────────────────────────────────────
# prod → api.appointmentturn.com ; staging → api.staging.appointmentturn.com
resource "aws_route53_record" "turn_api" {
  zone_id = local.zone_id
  name    = local.api_host
  type    = "A"

  alias {
    name                   = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
    zone_id                = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].hosted_zone_id
    evaluate_target_health = false
  }
}

# ─────────────────────────────────────────────────────────────────────────────
# EMAIL AUTHENTICATION — apex records for appointmentturn.com. Account-global,
# so prod-only (local.manage_shared_dns). Staging reuses the same verified
# sending domain; it creates no apex email records of its own.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_route53_record" "icloud_mx" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true # KAN-74: console-created mail records must converge, not collide
  zone_id         = local.zone_id
  name            = var.domain_root
  type            = "MX"
  ttl             = 300
  records = [
    "10 mx01.mail.icloud.com.",
    "10 mx02.mail.icloud.com.",
  ]
}

moved {
  from = aws_route53_record.icloud_mx
  to   = aws_route53_record.icloud_mx[0]
}

resource "aws_route53_record" "spf_apex" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true # KAN-74: console-created mail records must converge, not collide
  zone_id         = local.zone_id
  name            = var.domain_root
  type            = "TXT"
  ttl             = 300
  records = [
    "v=spf1 include:icloud.com include:amazonses.com ~all",
    "apple-domain=dQ2YDFqSacL2xzyy",
  ]
}

moved {
  from = aws_route53_record.spf_apex
  to   = aws_route53_record.spf_apex[0]
}

resource "aws_route53_record" "icloud_dkim" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true # KAN-74: console-created mail records must converge, not collide
  zone_id         = local.zone_id
  name            = "sig1._domainkey.${var.domain_root}"
  type            = "CNAME"
  ttl             = 300
  records         = ["sig1.dkim.${var.domain_root}.at.icloudmailadmin.com."]
}

moved {
  from = aws_route53_record.icloud_dkim
  to   = aws_route53_record.icloud_dkim[0]
}

# ── SES DKIM (3 CNAME records) ───────────────────────────────────────────────
# DKIM CNAMEs derived from the ACTUAL tokens SES generates for the identity
# (was hardcoded, which silently breaks verification if the identity is re-created).
# SES always issues exactly 3 tokens; count is gated on ses_enabled so it's 0
# (no identity → no records) until SES is turned on, then matches the real tokens.
resource "aws_route53_record" "ses_dkim" {
  count           = local.ses_enabled ? 3 : 0
  allow_overwrite = true # KAN-74: console-created mail records must converge, not collide
  zone_id         = local.zone_id
  name            = "${aws_ses_domain_dkim.main[0].dkim_tokens[count.index]}._domainkey.${var.domain_root}"
  type            = "CNAME"
  ttl             = 300
  records         = ["${aws_ses_domain_dkim.main[0].dkim_tokens[count.index]}.dkim.amazonses.com"]
}

# ── DMARC ─────────────────────────────────────────────────────────────────────
resource "aws_route53_record" "dmarc" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true # KAN-74: console-created mail records must converge, not collide
  zone_id         = local.zone_id
  name            = "_dmarc.${var.domain_root}"
  type            = "TXT"
  ttl             = 300
  records         = ["v=DMARC1; p=none; rua=mailto:support@${var.domain_root}"]
}

moved {
  from = aws_route53_record.dmarc
  to   = aws_route53_record.dmarc[0]
}

# Pre-existing rename (kept).
moved {
  from = aws_route53_record.api_custom_domain
  to   = aws_route53_record.turn_api
}

# ─────────────────────────────────────────────────────────────────────────────
# Resend sending domain (KAN-74 follow-up: SES production access denied; app
# transactional email + founders campaign go through Resend). Created via CLI
# on 2026-08-12 for immediate verification; allow_overwrite converges them.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_route53_record" "resend_dkim" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true
  zone_id         = local.zone_id
  name            = "resend._domainkey.${var.domain_root}"
  type            = "TXT"
  ttl             = 300
  records = [
    "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDP9uVbG9AxdVAoagV66z1iV1S9XY+BQu9sGPoE8QMUFoIurUH3zu7fVVq0WlLzypsvaR8Xiitii9vTjRY58PNS43+5IkQCqWERBTLik0LbqcGa9jxhunDOgZZOtF0nUh4DVdUO33GtajVJGdANfp1mJex3QoD5xeDDgDKJ5Cz12wIDAQAB",
  ]
}

resource "aws_route53_record" "resend_send_mx" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true
  zone_id         = local.zone_id
  name            = "send.${var.domain_root}"
  type            = "MX"
  ttl             = 300
  records         = ["10 feedback-smtp.us-east-1.amazonses.com"]
}

resource "aws_route53_record" "resend_send_spf" {
  count           = local.manage_shared_dns ? 1 : 0
  allow_overwrite = true
  zone_id         = local.zone_id
  name            = "send.${var.domain_root}"
  type            = "TXT"
  ttl             = 300
  records         = ["v=spf1 include:amazonses.com ~all"]
}
