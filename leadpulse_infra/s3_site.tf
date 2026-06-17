# ─────────────────────────────────────────────────────────────────────────────
# s3_site.tf — Marketing site S3 bucket (private, OAC-only) and its bucket policy.
#
# MULTI-ENV: the public marketing site is PROD-ONLY (local.manage_shared_dns).
# Staging is a dashboard-only environment, so it creates none of these. `moved`
# blocks migrate the existing prod state into the count form with no destroy.
# ─────────────────────────────────────────────────────────────────────────────

# ── S3 BUCKET: MARKETING SITE (PRIVATE, prod-only) ───────────────────────────
resource "aws_s3_bucket" "site" {
  count = local.marketing_enabled ? 1 : 0
  # Canonical keeps the existing global name (prod zero-diff); a non-canonical
  # marketing env gets an env-scoped name so it never collides with prod's bucket.
  bucket = local.is_canonical ? "appointmentturn-site" : "${local.prefix}-site"

  tags = {
    Name = "appointmentturn-marketing-site"
  }
}

moved {
  from = aws_s3_bucket.site
  to   = aws_s3_bucket.site[0]
}

resource "aws_s3_bucket_public_access_block" "site" {
  count                   = local.marketing_enabled ? 1 : 0
  bucket                  = aws_s3_bucket.site[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

moved {
  from = aws_s3_bucket_public_access_block.site
  to   = aws_s3_bucket_public_access_block.site[0]
}

# ── S3 BUCKET POLICY: OAC-ONLY ACCESS (prod-only) ────────────────────────────
resource "aws_s3_bucket_policy" "site" {
  count  = local.marketing_enabled ? 1 : 0
  bucket = aws_s3_bucket.site[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudFrontOACAccess"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.site[0].arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.site[0].arn
          }
        }
      }
    ]
  })
}

moved {
  from = aws_s3_bucket_policy.site
  to   = aws_s3_bucket_policy.site[0]
}
