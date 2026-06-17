# ═══════════════════════════════════════════════════════════════════════════════
#  APP_HOSTING.TF — NEW FILE
#  Static hosting for the dashboard at app.appointmentturn.com
# ═══════════════════════════════════════════════════════════════════════════════
#  Zero-trust posture:
#    • S3 bucket is fully private (Block Public Access ON, no bucket ACLs).
#    • Only this CloudFront distribution can read it, via Origin Access Control
#      (OAC, SigV4) + a bucket policy scoped to this distribution's ARN.
#    • Viewer protocol forced to HTTPS; TLS 1.2 minimum.
#    • Security headers applied via a response-headers policy (HSTS, no-sniff,
#      frame-deny, referrer policy).
#
#  PREREQUISITE: the ACM certificate (us-east-1) must cover app.appointmentturn.com.
#  Your apigateway.tf references aws_acm_certificate.cert; CloudFront requires the
#  cert in us-east-1 (it is). If `cert` does not yet list app. as a SAN, add it to
#  the certificate's subject_alternative_names and re-validate before applying this.
# ═══════════════════════════════════════════════════════════════════════════════

locals {
  app_domain      = local.dashboard_host # prod: app.appointmentturn.com ; staging: staging.appointmentturn.com
  app_bucket_name = "${local.prefix}-app-dashboard"
}

# ── Private S3 bucket ─────────────────────────────────────────────────────────
resource "aws_s3_bucket" "app" {
  bucket        = local.app_bucket_name
  force_destroy = true # versioned bucket of rebuildable dashboard assets — allow empty+replace on rename
}

resource "aws_s3_bucket_public_access_block" "app" {
  bucket                  = aws_s3_bucket.app.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "app" {
  bucket = aws_s3_bucket.app.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "app" {
  bucket = aws_s3_bucket.app.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

# ── Origin Access Control (SigV4 to S3) ──────────────────────────────────────
resource "aws_cloudfront_origin_access_control" "app" {
  name                              = "${local.prefix}-app-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ── Optional edge Basic-Auth lock (staging) ──────────────────────────────────
# Keeps the staging dashboard SHELL non-public. The dashboard DATA is always
# Cognito-protected at the API layer; this is an extra gate so the staging site
# isn't crawlable/visitable by the public. Disabled in prod (enable_site_basic_auth
# = false) → no function_association is emitted, so the prod plan is zero-diff.
# NOTE: CloudFront Functions can't read secrets at runtime, so the credential is
# embedded (base64) at build time — fine for a staging gate, not a prod control.
resource "aws_cloudfront_function" "dash_basic_auth" {
  count   = var.enable_site_basic_auth ? 1 : 0
  name    = "${local.prefix}-dash-basic-auth"
  runtime = "cloudfront-js-2.0"
  comment = "HTTP Basic Auth gate for the ${var.environment} dashboard shell"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      var headers = request.headers;
      var expected = "Basic ${base64encode("${var.site_basic_auth_user}:${var.site_basic_auth_password}")}";
      if (!headers.authorization || headers.authorization.value !== expected) {
        return {
          statusCode: 401,
          statusDescription: "Unauthorized",
          headers: { "www-authenticate": { value: "Basic realm=\"staging\"" } }
        };
      }
      return request;
    }
  EOT
}

# ── Security response headers ────────────────────────────────────────────────
resource "aws_cloudfront_response_headers_policy" "app_security" {
  name = "${local.prefix}-app-security-headers"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }
    content_type_options { override = true }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
  }
}

# ── CloudFront distribution ───────────────────────────────────────────────────
resource "aws_cloudfront_distribution" "app" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "AppointmentTurn dashboard — ${local.app_domain}"
  default_root_object = "index.html"
  aliases             = [local.app_domain]
  price_class         = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.app.bucket_regional_domain_name
    origin_id                = "s3-app"
    origin_access_control_id = aws_cloudfront_origin_access_control.app.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-app"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    # AWS managed CachingOptimized policy
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6"
    response_headers_policy_id = aws_cloudfront_response_headers_policy.app_security.id

    # NOTE: NO developer Basic-Auth on the dashboard/portal. Real users must reach
    # it after checkout to onboard (email/phone/password). The dashboard is still
    # Cognito-protected at the API layer; enable_site_basic_auth now gates only the
    # marketing apex (see cloudfront.tf). prod was already false here → zero-diff.
  }

  # SPA-style routing: serve index.html for /dashboard, /dashboard?fub_connected=...
  # (S3 returns 403/404 for the "directory" path; rewrite to the page).
  custom_error_response {
    error_code            = 403
    response_code         = 200
    response_page_path    = "/dashboard/index.html"
    error_caching_min_ttl = 10
  }
  custom_error_response {
    error_code            = 404
    response_code         = 200
    response_page_path    = "/dashboard/index.html"
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    # Use the VALIDATED cert ARN (same value as .cert.arn, so prod stays zero-diff,
    # but staging waits for DNS validation before attaching).
    acm_certificate_arn      = aws_acm_certificate_validation.cert.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# ── Bucket policy: only this distribution may read ───────────────────────────
resource "aws_s3_bucket_policy" "app" {
  bucket = aws_s3_bucket.app.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontOACRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.app.arn}/*"
      Condition = {
        StringEquals = {
          "AWS:SourceArn" = aws_cloudfront_distribution.app.arn
        }
      }
    }]
  })
}

# ── Route 53 alias → CloudFront ──────────────────────────────────────────────
resource "aws_route53_record" "app" {
  zone_id = local.zone_id
  name    = local.app_domain
  type    = "A"
  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = "Z2FDTNDATAQYW2" # CloudFront's fixed hosted zone ID
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "app_aaaa" {
  zone_id = local.zone_id
  name    = local.app_domain
  type    = "AAAA"
  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = "Z2FDTNDATAQYW2"
    evaluate_target_health = false
  }
}

output "app_cloudfront_domain" {
  description = "CloudFront domain for the dashboard (point app. CNAME/alias here)."
  value       = aws_cloudfront_distribution.app.domain_name
}
