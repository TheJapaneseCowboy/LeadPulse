#!/usr/bin/env bash
# =============================================================================
# deploy_frontend.sh <dev|prod> — sync the marketing site + dashboard to S3 and
# invalidate CloudFront for ONE environment. NO Terraform, NO prod gate here.
#
# This is the shared front-end step, called by:
#   • deploy.sh           (local, DEV only)
#   • cicd/buildspec.yml  (pipeline, after `terraform apply` for dev AND prod)
#
# The PIPELINE is the only path that ever passes "prod" here; prod gating lives
# in the pipeline's manual-approval stage, not in this script.
# =============================================================================
set -euo pipefail

ENV="${1:?usage: deploy_frontend.sh <dev|prod>}"
case "$ENV" in
  dev)
    MKT_HOST="dev.appointmentturn.com"
    DASH_HOST="app.dev.appointmentturn.com"
    MKT_BUCKET="leadpulse-dev-site"
    DASH_BUCKET="leadpulse-dev-app-dashboard"
    ;;
  prod)
    MKT_HOST="appointmentturn.com"
    DASH_HOST="app.appointmentturn.com"
    MKT_BUCKET="appointmentturn-site"
    DASH_BUCKET="leadpulse-prod-app-dashboard"
    ;;
  *) echo "ERROR: env must be 'dev' or 'prod' (got '$ENV')" >&2; exit 1 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB="$SCRIPT_DIR/../code/website"
DASH="$SCRIPT_DIR/../code/dashboard"

# Resolve a CloudFront distribution ID by one of its aliases (CNAMEs).
dist_id() {
  aws cloudfront list-distributions \
    --query "DistributionList.Items[?contains(Aliases.Items, '$1')].Id | [0]" \
    --output text
}

echo "==> [$ENV] marketing site → s3://$MKT_BUCKET/"
if [ "$ENV" = "prod" ]; then
  # test.html is the internal lead-injection test page and demo.html the public
  # demo listing (dev tenant flagged demo_public) — never ship either to prod.
  aws s3 sync "$WEB" "s3://$MKT_BUCKET/" --delete \
    --exclude ".*" --exclude "*.DS_Store" --exclude "test.html" --exclude "demo.html"
else
  aws s3 sync "$WEB" "s3://$MKT_BUCKET/" --delete \
    --exclude ".*" --exclude "*.DS_Store"
fi
MKT_DIST="$(dist_id "$MKT_HOST")"
if [ -n "$MKT_DIST" ] && [ "$MKT_DIST" != "None" ]; then
  aws cloudfront create-invalidation --distribution-id "$MKT_DIST" --paths "/*" >/dev/null
  echo "    invalidated $MKT_DIST"
else
  echo "    WARN: no CloudFront distribution found for alias $MKT_HOST" >&2
fi

# Dashboard → /dashboard/ PREFIX (NOT bucket root — SPA breaks otherwise).
echo "==> [$ENV] dashboard → s3://$DASH_BUCKET/dashboard/"
aws s3 sync "$DASH" "s3://$DASH_BUCKET/dashboard/" --delete \
  --exclude ".*" --exclude "*.DS_Store"
DASH_DIST="$(dist_id "$DASH_HOST")"
if [ -n "$DASH_DIST" ] && [ "$DASH_DIST" != "None" ]; then
  aws cloudfront create-invalidation --distribution-id "$DASH_DIST" --paths "/*" >/dev/null
  echo "    invalidated $DASH_DIST"
else
  echo "    WARN: no CloudFront distribution found for alias $DASH_HOST" >&2
fi

echo "==> [$ENV] front-end deploy complete."
