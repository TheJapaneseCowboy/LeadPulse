# =============================================================================
# appointmentturn.com — static site infrastructure
# S3 (private) + CloudFront + ACM + Route 53
# =============================================================================

# --- Primary site bucket (private — served only through CloudFront) ---
resource "aws_s3_bucket" "site" {
  bucket = "appointmentturn-site"
}

# Lock the bucket private in code (OAC reads it; nothing else can)
resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# --- ACM cert (must be us-east-1 for CloudFront) ---
resource "aws_acm_certificate" "cert" {
  provider                  = aws.us_east_1
  domain_name               = "appointmentturn.com"
  subject_alternative_names = [
    "appointmentturn.com",
    "app.appointmentturn.com",
    "api.appointmentturn.com"
  ]
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}

# --- Route 53 zones ---
resource "aws_route53_zone" "turn" { name = "appointmentturn.com" }
resource "aws_route53_zone" "round" { name = "appointmentround.com" }
resource "aws_route53_zone" "robin" { name = "appointmentrobin.com" }

# --- AUTOMATIC DNS VALIDATION HANDSHAKE ---
# This block extracts the validation details from ACM and creates records in Route 53
resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.cert.domain_validation_options : dvo.domain_name => dvo
  }

  zone_id = aws_route53_zone.turn.zone_id
  name    = each.value.resource_record_name
  type    = each.value.resource_record_type
  records = [each.value.resource_record_value]
  ttl     = 60
  allow_overwrite = true   # <-- adopt the records you already created manually
}

# This waiter block forces Terraform to halt until ACM validation succeeds
resource "aws_acm_certificate_validation" "cert" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.cert.arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}

# --- Route 53 Routing Records ---
# Apex -> CloudFront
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

# www -> CloudFront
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

# --- CloudFront Infrastructure ---
resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "appointmentturn-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  default_root_object = "index.html"
  aliases = [
  "appointmentturn.com",
  "www.appointmentturn.com",
  "app.appointmentturn.com",
  "api.appointmentturn.com",
 ]

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
  }

  # Maps the validated certificate safely
  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.cert.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  # Recommended SPA custom error handling
  custom_error_response {
    error_code            = 403
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  price_class = "PriceClass_100"
}

# Bucket policy: secure connection restriction
resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.site.arn}/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn } }
    }]
  })
}