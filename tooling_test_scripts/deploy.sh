#!/usr/bin/env bash
# =============================================================================
# deploy.sh — deploy the marketing site + dashboard for ONE environment.
#
#   Usage:  ./deploy.sh <dev|prod>
#
# Same source tree for both envs — the front-end is host-aware (checkout.js,
# auth-nav.js, dashboard/index.html detect dev.* vs prod at runtime), so there
# is NO per-env source fork. Only the target bucket/distribution differs.
#
# CloudFront distribution IDs are resolved by ALIAS at run time, so this never
# goes stale or cross-wires envs (the old website_update script hardcoded IDs
# and pointed app.appointmentturn.com at a dev-named bucket).
# =============================================================================
set -euo pipefail

ENV="${1:?usage: ./deploy.sh <dev|prod>}"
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

echo "============================================================"
echo "  ENV:        $ENV"
echo "  MARKETING:  $MKT_HOST   ←  s3://$MKT_BUCKET"
echo "  DASHBOARD:  $DASH_HOST  ←  s3://$DASH_BUCKET/dashboard/"
echo "============================================================"

# Guardrail before mutating prod.
if [ "$ENV" = "prod" ]; then
  read -r -p "Deploy to PRODUCTION. Type 'prod' to continue: " ack
  [ "$ack" = "prod" ] || { echo "Aborted." >&2; exit 1; }
fi

# ── 1) Marketing site → bucket root ──────────────────────────────────────────
echo "==> [$ENV] marketing site → s3://$MKT_BUCKET/"
aws s3 sync "$WEB" "s3://$MKT_BUCKET/" --delete \
  --exclude ".*" --exclude "*.DS_Store"
MKT_DIST="$(dist_id "$MKT_HOST")"
if [ -n "$MKT_DIST" ] && [ "$MKT_DIST" != "None" ]; then
  aws cloudfront create-invalidation --distribution-id "$MKT_DIST" --paths "/*" >/dev/null
  echo "    invalidated $MKT_DIST"
else
  echo "    WARN: no CloudFront distribution found for alias $MKT_HOST" >&2
fi

# ── 2) Dashboard → /dashboard/ PREFIX (NOT bucket root — SPA breaks otherwise) ─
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

echo "==> [$ENV] deploy complete."
