# ─────────────────────────────────────────────────────────────────────────────
# create_website_buckets.tf
# Marketing site infrastructure: S3 (private) + CloudFront + ACM + Route 53
# Security Spec §10: HTTPS-only, TLS 1.2 minimum, OAC (no public bucket access)
# ─────────────────────────────────────────────────────────────────────────────

# ── S3 BUCKET: MARKETING SITE (PRIVATE) ──────────────────────────────────────
# Served exclusively through CloudFront via OAC. No public access.
resource "aws_s3_bucket" "site" {
  bucket = "appointmentturn-site"

  tags = {
    Name = "appointmentturn-marketing-site"
  }
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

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

# Waiter: forces Terraform to wait until certificate validation completes
resource "aws_acm_certificate_validation" "cert" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.cert.arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}

# ── CLOUDFRONT: ORIGIN ACCESS CONTROL ────────────────────────────────────────
# OAC (Origin Access Control) restricts S3 access to CloudFront only.
# No public URLs, no presigned links needed.
resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "appointmentturn-oac"
  description                       = "OAC for appointmentturn.com marketing site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ── CLOUDFRONT: CACHE POLICY (MANAGED) ───────────────────────────────────────
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

# ── CLOUDFRONT: REDIRECT FUNCTION (LEGAL PAGE) ───────────────────────────────
# Redirects /legal.html → /subpages/legal.html
resource "aws_cloudfront_function" "legal_redirect" {
  name    = "RedirectLegal"
  runtime = "cloudfront-js-1.0"
  comment = "Redirects /legal.html to /subpages/legal.html"
  publish = true

  code = <<-EOT
    function handler(event) {
        var request = event.request;
        if (request.uri === '/legal.html') {
            return {
                statusCode: 301,
                statusDescription: 'Moved Permanently',
                headers: {
                    'location': { value: '/subpages/legal.html' }
                }
            };
        }
        return request;
    }
  EOT
}

# ── CLOUDFRONT: DISTRIBUTION ────────────────────────────────────────────────
# Serves appointmentturn.com and all subdomains over HTTPS with global CDN.
# Custom error handling for SPA routing (404 → index.html).
resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  default_root_object = "index.html"
  price_class         = "PriceClass_100"  # US, EU, Asia, Australia

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  aliases = [
    "appointmentturn.com",
    "www.appointmentturn.com",
    "app.appointmentturn.com",
    "api.appointmentturn.com",
  ]

  default_cache_behavior {
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"  # Force HTTPS
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id

    # Attach legal redirect function
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.legal_redirect.arn
    }
  }

  # Use validated certificate from ACM
  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.cert.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  # SPA routing: 403/404 errors → index.html (client-side routing takes over)
  custom_error_response {
    error_code            = 403
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 404
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  tags = {
    Name = "appointmentturn-distribution"
  }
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

# ── S3 BUCKET POLICY: OAC-ONLY ACCESS ────────────────────────────────────────
# Restrict bucket access to CloudFront via OAC. No public reads.
resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudFrontOACAccess"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.site.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.site.arn
          }
        }
      }
    ]
  })
}
