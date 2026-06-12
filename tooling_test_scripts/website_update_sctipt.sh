#!/bin/bash
# =============================================================================
# deploy.sh — deploys BOTH sites. Run from tooling_test_scripts/
#
# Two independent sites, two buckets, two CloudFront distributions. They share
# nothing — never collapse them into a single sync. Each section cd's from the
# script's own directory so paths stay correct regardless of where you launch it.
# =============================================================================
set -e

# Resolve the script's own directory, so `cd` is reliable no matter the caller's cwd.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# -----------------------------------------------------------------------------
# 1) MARKETING SITE  →  appointmentturn.com
#    source : code/website/        bucket: appointmentturn-site (ROOT)
#    cdn    : E6P3EAUHZCYDW
#    note   : excludes test tooling so it never reaches the public bucket.
# -----------------------------------------------------------------------------
echo "==> Deploying marketing site (appointmentturn.com)…"
cd "$SCRIPT_DIR/../code/website"
aws s3 sync . s3://appointmentturn-site/ --delete \
  --exclude ".*" --exclude "*.DS_Store" --exclude "test_scripts_tools/*"
aws cloudfront create-invalidation --distribution-id E6P3EAUHZCYDW --paths "/*"
echo "    Marketing site deployed."

# -----------------------------------------------------------------------------
# 2) DASHBOARD  →  app.appointmentturn.com
#    source : code/dashboard/      bucket: leadpulse-dev-app-dashboard
#    target : the dashboard/ PREFIX (NOT the bucket root — SPA breaks otherwise)
#    cdn    : E12GV60KU6J9PX
# -----------------------------------------------------------------------------
echo "==> Deploying dashboard (app.appointmentturn.com)…"
cd "$SCRIPT_DIR/../code/dashboard"
aws s3 sync . s3://leadpulse-dev-app-dashboard/dashboard/ --delete \
  --exclude ".*" --exclude "*.DS_Store"
aws cloudfront create-invalidation --distribution-id E12GV60KU6J9PX --paths "/*"
echo "    Dashboard deployed."

echo "==> Both sites deployed."
