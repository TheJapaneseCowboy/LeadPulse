#!/usr/bin/env bash
# =============================================================================
# deploy.sh — LOCAL deploy. DEV ONLY, by design.
#
#   Usage:  ./deploy.sh           (deploys dev)
#           ./deploy.sh dev        (same)
#
# Production is reachable ONLY through the CI/CD pipeline (push to main →
# automatic dev → manual approval → prod). There is intentionally NO local path
# to prod: this script refuses anything but dev, and tf.sh refuses non-dev
# apply/destroy. Keep it that way — it's the safety guarantee.
#
# Runs, for dev: terraform apply (infra + Lambdas) then the front-end sync.
# =============================================================================
set -euo pipefail

ENV="${1:-dev}"
if [ "$ENV" != "dev" ]; then
  echo "ERROR: local deploys are DEV ONLY (got '$ENV')." >&2
  echo "       Prod changes go through the CI/CD pipeline: push to main, then" >&2
  echo "       approve the prod stage. There is no local path to production." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$SCRIPT_DIR/../leadpulse_infra"

echo "============================================================"
echo "  LOCAL DEPLOY → DEV  (prod is pipeline-only)"
echo "============================================================"

# 1) Terraform (infra + Lambdas) for dev, via tf.sh (binds the dev backend/var-file).
echo "==> [dev] terraform apply (infra + lambdas)…"
( cd "$INFRA_DIR" && ./tf.sh dev apply )

# 2) Front-end (marketing + dashboard) for dev.
echo "==> [dev] front-end…"
"$SCRIPT_DIR/deploy_frontend.sh" dev

echo "==> [dev] deploy complete."
