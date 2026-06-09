# ─────────────────────────────────────────────────────────────────────────────
# frontend.tf — Frontend orchestration (infrastructure moved to dedicated files)
# ─────────────────────────────────────────────────────────────────────────────
# This file is now minimal. All resources have been organized into:
# - cloudfront.tf:  CloudFront distributions, OAC, and functions
# - route53.tf:     Route 53 zones and DNS records
# - s3.tf:          S3 buckets, encryption, versioning, and policies
#
# If this file becomes empty, it can be safely deleted.
# ─────────────────────────────────────────────────────────────────────────────
