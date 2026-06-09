# ─────────────────────────────────────────────────────────────────────────────
# s3_site.tf — Marketing site S3 bucket (private, OAC-only) and its bucket policy.
# Reorganized only — no resource changed.
# ─────────────────────────────────────────────────────────────────────────────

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
