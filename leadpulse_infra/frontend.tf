# ─────────────────────────────────────────────────────────────────────────────
# Frontend hosting — S3 bucket + CloudFront distribution (OAC, HTTPS-only).
# Security Spec §10: HTTPS-only, TLS 1.2 minimum, HTTP→HTTPS redirect.
# Static assets only — no PII in S3. SSE-S3 is sufficient here.
# Master Doc §14: S3 + CloudFront at ~$0.50–$2/month.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "dashboard" {
  count  = var.enable_dashboard_hosting ? 1 : 0
  bucket = "${local.prefix}-dashboard-${local.account_id}"
}

resource "aws_s3_bucket_public_access_block" "dashboard" {
  count                   = var.enable_dashboard_hosting ? 1 : 0
  bucket                  = aws_s3_bucket.dashboard[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dashboard" {
  count  = var.enable_dashboard_hosting ? 1 : 0
  bucket = aws_s3_bucket.dashboard[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "dashboard" {
  count  = var.enable_dashboard_hosting ? 1 : 0
  bucket = aws_s3_bucket.dashboard[0].id
  versioning_configuration { status = "Enabled" }
}

# ── CloudFront OAC (Origin Access Control — replaces legacy OAI) ──────────────
resource "aws_cloudfront_origin_access_control" "dashboard" {
  count                             = var.enable_dashboard_hosting ? 1 : 0
  name                              = "${local.prefix}-dashboard-oac"
  description                       = "OAC for LeadPulse dashboard bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "dashboard" {
  count   = var.enable_dashboard_hosting ? 1 : 0
  enabled = true
  comment = "${local.prefix} broker/agent dashboard"

  default_root_object = "index.html"

  origin {
    domain_name              = aws_s3_bucket.dashboard[0].bucket_regional_domain_name
    origin_id                = "s3-dashboard"
    origin_access_control_id = aws_cloudfront_origin_access_control.dashboard[0].id
  }

  default_cache_behavior {
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "s3-dashboard"
    compress               = true
    viewer_protocol_policy = "redirect-to-https"

    forwarded_values {
      query_string = false
      cookies { forward = "none" }
    }

    min_ttl     = 0
    default_ttl = 3600
    max_ttl     = 86400
  }

  # SPA fallback — return index.html on 403/404 so client-side routing works.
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

  viewer_certificate {
    cloudfront_default_certificate = true
    minimum_protocol_version       = "TLSv1.2_2021"
  }

  # Security Spec §10: HTTPS-only enforced.
  # HTTP requests redirect to HTTPS via viewer_protocol_policy above.
}

# Grant CloudFront OAC permission to read from the S3 bucket.
data "aws_iam_policy_document" "s3_oac" {
  count = var.enable_dashboard_hosting ? 1 : 0
  statement {
    sid       = "CloudFrontOAC"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.dashboard[0].arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.dashboard[0].arn]
    }
  }
}

resource "aws_s3_bucket_policy" "dashboard" {
  count  = var.enable_dashboard_hosting ? 1 : 0
  bucket = aws_s3_bucket.dashboard[0].id
  policy = data.aws_iam_policy_document.s3_oac[0].json
}
