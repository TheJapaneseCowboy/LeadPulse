#!/usr/bin/env bash
# =============================================================================
# tf.sh — run Terraform against ONE LeadPulse environment's state, safely.
#
# Usage:  ./tf.sh <dev|prod|staging> <terraform-cmd> [extra args]
# Examples:
#   ./tf.sh dev  plan
#   ./tf.sh prod plan
#   ./tf.sh dev  apply
#   ./tf.sh prod apply
#   ./tf.sh dev  state list
#
# Why this exists: the backend (which state you touch) and the -var-file MUST
# match. Doing it by hand, it is trivial to plan/apply one env against another
# env's state. This wrapper binds them together so they can never mismatch:
# it always re-points the backend at THIS env and always passes THIS env's
# tfvars. It also makes you confirm before any prod mutation.
# =============================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"   # always run from leadpulse_infra/

ENV="${1:?usage: ./tf.sh <dev|prod|staging> <terraform-cmd> [args]}"
CMD="${2:?usage: ./tf.sh <dev|prod|staging> <terraform-cmd> [args]}"
shift 2

case "$ENV" in
  dev|prod|staging) ;;
  *) echo "ERROR: env must be dev, prod, or staging (got '$ENV')" >&2; exit 1 ;;
esac

BACKEND="backend-${ENV}.s3.tfbackend"
VARFILE="${ENV}.tfvars"
[ -f "$BACKEND" ] || { echo "ERROR: missing $BACKEND" >&2; exit 1; }
[ -f "$VARFILE" ] || { echo "ERROR: missing $VARFILE" >&2; exit 1; }

echo "============================================================"
echo "  ENV:      $ENV"
echo "  STATE:    env/${ENV}/terraform.tfstate"
echo "  VAR-FILE: $VARFILE"
echo "  RUN:      terraform $CMD $*"
echo "============================================================"

# Soft warning: plans touching the Google IdP need these or Terraform prompts.
if [ -z "${TF_VAR_google_client_id:-}" ] || [ -z "${TF_VAR_google_client_secret:-}" ]; then
  echo "WARN: TF_VAR_google_client_id / TF_VAR_google_client_secret not set —" >&2
  echo "      Cognito-touching plans will prompt for them." >&2
fi

# Always re-point the working dir at THIS env's remote state, so a backend left
# over from a previous env can never be used by accident.
terraform init -reconfigure -backend-config="$BACKEND" -input=false >/dev/null
echo ">> backend now: $(jq -r '.backend.config.key' .terraform/terraform.tfstate)"

# Mutations are DEV-ONLY locally. prod/staging changes go through the CI/CD
# pipeline (push to main → automatic dev → manual prod approval). There is no
# local path to prod. Read-only commands (plan/output/state/refresh) stay allowed
# for any env so you can still inspect prod.
if [ "$ENV" != "dev" ] && { [ "$CMD" = "apply" ] || [ "$CMD" = "destroy" ]; }; then
  echo "ERROR: '$CMD' on '$ENV' is blocked locally — non-dev changes deploy via the" >&2
  echo "       CI/CD pipeline (push to main, then approve the prod stage)." >&2
  echo "       (Read-only commands like 'plan' are still allowed.)" >&2
  exit 1
fi

# Variable-consuming commands get the matching -var-file; the rest don't.
# (Note: to apply a SAVED plan file, run terraform directly — a saved plan
#  already encodes its vars and -var-file would conflict.)
case "$CMD" in
  plan|apply|destroy|refresh|import|console)
    exec terraform "$CMD" -var-file="$VARFILE" "$@" ;;
  *)
    exec terraform "$CMD" "$@" ;;
esac
