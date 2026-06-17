# ─────────────────────────────────────────────────────────────────────────────
# cloudfront.tf — CloudFront OAC, cache policy, legal-redirect function, distribution.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

# ── CLOUDFRONT: ORIGIN ACCESS CONTROL ────────────────────────────────────────
# OAC (Origin Access Control) restricts S3 access to CloudFront only.
# No public URLs, no presigned links needed.
# MULTI-ENV: the marketing site (OAC + redirect function + distribution) is
# PROD-ONLY (local.manage_shared_dns). Staging is dashboard-only. Names are kept
# as literals so the prod plan stays zero-diff; `moved` blocks migrate the
# existing prod state into the count form with no destroy.
resource "aws_cloudfront_origin_access_control" "site" {
  count                             = local.marketing_enabled ? 1 : 0
  name                              = local.is_canonical ? "appointmentturn-oac" : "${local.prefix}-oac"
  description                       = "OAC for appointmentturn.com marketing site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

moved {
  from = aws_cloudfront_origin_access_control.site
  to   = aws_cloudfront_origin_access_control.site[0]
}

# ── CLOUDFRONT: CACHE POLICY (MANAGED) ───────────────────────────────────────
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

# ── CLOUDFRONT: REDIRECT FUNCTION (LEGAL PAGE) ───────────────────────────────
# Redirects /legal.html → /subpages/legal.html
resource "aws_cloudfront_function" "legal_redirect" {
  count   = local.marketing_enabled ? 1 : 0
  name    = local.is_canonical ? "RedirectLegal" : "RedirectLegal-${local.prefix}"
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

moved {
  from = aws_cloudfront_function.legal_redirect
  to   = aws_cloudfront_function.legal_redirect[0]
}

locals {
  # CloudFront allows ONE viewer-request function per behavior. On a Basic-Auth
  # env (dev) the auth gate takes that slot so the apex (dev.appointmentturn.com)
  # prompts for the same dev/<password> as the dashboard; otherwise the legal
  # redirect keeps the slot. prod (enable_site_basic_auth=false) → legal redirect,
  # identical to before → zero-diff. one() yields null when a count-gated fn is absent.
  site_viewer_request_fn = var.enable_site_basic_auth ? one(aws_cloudfront_function.dash_basic_auth[*].arn) : one(aws_cloudfront_function.legal_redirect[*].arn)
}

# ── CLOUDFRONT: DISTRIBUTION (marketing site) ────────────────────────────────
# Serves the apex + www over HTTPS with global CDN.
# Custom error handling for SPA routing (404 → index.html).
resource "aws_cloudfront_distribution" "site" {
  count               = local.marketing_enabled ? 1 : 0
  enabled             = true
  default_root_object = "index.html"
  price_class         = "PriceClass_100" # US, EU, Asia, Australia

  origin {
    domain_name              = aws_s3_bucket.site[0].bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site[0].id
  }

  aliases = [
    local.site_host, # appointmentturn.com
    local.www_host,  # www.appointmentturn.com
  ]

  default_cache_behavior {
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https" # Force HTTPS
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id

    # Viewer-request slot: Basic-Auth gate on dev, legal redirect otherwise.
    dynamic "function_association" {
      for_each = local.site_viewer_request_fn != null ? [1] : []
      content {
        event_type   = "viewer-request"
        function_arn = local.site_viewer_request_fn
      }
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

moved {
  from = aws_cloudfront_distribution.site
  to   = aws_cloudfront_distribution.site[0]
}
