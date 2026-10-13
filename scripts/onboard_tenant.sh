#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# onboard_tenant.sh
# Creates a new LeadPulse tenant end-to-end:
#   1. Generates team ID + HMAC webhook secret
#   2. Stores HMAC in Secrets Manager
#   3. Creates team record in DynamoDB
#   4. Creates broker Cognito account with permanent password
#   5. Prints webhook URL + credentials summary
#
# Usage: ./onboard_tenant.sh <dev|prod> --bypass-payment-gate   (operator exception only)
#   The first argument selects the environment; resources are looked up under
#   the leadpulse-<env> prefix (Terraform var.environment).
# Requires: aws CLI configured, openssl, jq
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── Environment (required first argument) ────────────────────────────────────
ENV="${1:-}"
case "$ENV" in
  dev|prod) ;;
  *)
    echo "Usage: $0 <dev|prod>" >&2
    echo "  dev  → leadpulse-dev-* resources (dev.appointmentturn.com)" >&2
    echo "  prod → leadpulse-prod-* resources (appointmentturn.com)" >&2
    exit 2
    ;;
esac

# ── NOT THE NORMAL PATH (2026-10-12) ─────────────────────────────────────────
# Customers buy the Team plan on the site: Stripe checkout → verified payment →
# stripe_webhook provisions the tenant → onboarding screen creates the login →
# the dashboard runs FUB connect, lead sources, agents and texting registration.
# This script creates a tenant WITHOUT a payment and WITHOUT the welcome
# e-mails, so it is only for an operator recovery/backfill with an explicit
# flag. Every use is an exception to record, not a standard operating step.
if [[ "${2:-}" != "--bypass-payment-gate" ]]; then
  echo "refusing: this script bypasses the payment gate and the self-serve onboarding e-mails." >&2
  echo "Customers sign up at /subpages/team.html. For an operator exception run:" >&2
  echo "  $0 <dev|prod> --bypass-payment-gate" >&2
  exit 2
fi

# ── Static config — edit these to match your deployment ──────────────────────
REGION="us-east-1"
PREFIX="leadpulse-${ENV}"       # must match your Terraform var.environment

# ── Resolve AWS resource names from the prefix (no terraform needed) ──────────
echo "→ Looking up AWS resources for prefix '${PREFIX}'..."

TABLE_NAME=$(aws dynamodb list-tables \
  --region "$REGION" \
  --query "TableNames[?contains(@, '${PREFIX}-master')] | [0]" \
  --output text)

BROKER_POOL_ID=$(aws cognito-idp list-user-pools \
  --max-results 20 \
  --region "$REGION" \
  --query "UserPools[?contains(Name, '${PREFIX}-brokers')].Id | [0]" \
  --output text)

API_ENDPOINT=$(aws apigatewayv2 get-apis \
  --region "$REGION" \
  --query "Items[?contains(Name, '${PREFIX}-api')].ApiEndpoint | [0]" \
  --output text)

# Validate lookups succeeded
if [[ -z "$TABLE_NAME"    || "$TABLE_NAME"    == "None" ]]; then echo "ERROR: DynamoDB table not found for prefix '${PREFIX}'"; exit 1; fi
if [[ -z "$BROKER_POOL_ID" || "$BROKER_POOL_ID" == "None" ]]; then echo "ERROR: Cognito broker pool not found for prefix '${PREFIX}'"; exit 1; fi
if [[ -z "$API_ENDPOINT"  || "$API_ENDPOINT"  == "None" ]]; then echo "ERROR: API Gateway not found for prefix '${PREFIX}'"; exit 1; fi

echo "  Table:       $TABLE_NAME"
echo "  Broker pool: $BROKER_POOL_ID"
echo "  API:         $API_ENDPOINT"
echo ""

# ── Collect inputs ────────────────────────────────────────────────────────────
read -p  "Broker email:                        " BROKER_EMAIL
read -sp "Broker password (min 12 chars):      " BROKER_PASSWORD; echo
read -p  "Brokerage name:                      " BROKERAGE_NAME
read -p  "Agent name:                          " AGENT_NAME
read -p  "AI persona name (e.g. Sarah):        " AI_PERSONA_NAME
read -p  "Twilio number (+1XXXXXXXXXX):        " TWILIO_NUMBER
read -p  "CRM type (follow_up_boss/sierra/kvcore): " CRM_TYPE
read -p  "Plan (solo/team/brokerage):          " PLAN

# ── Derived values ────────────────────────────────────────────────────────────
TEAM_ID="TEAM-$(openssl rand -hex 12)"      # same shape checkout mints (TEAM- + 24 hex)
HMAC_SECRET="$(openssl rand -hex 32)"
CREATED_AT_MS="$(( $(date -u +%s) * 1000 ))"   # epoch ms, like stripe_webhook/verify.mjs buildTenantMetadataItem
case "$PLAN" in
  solo) MAX_AGENTS=1 ;; team) MAX_AGENTS=10 ;; brokerage) MAX_AGENTS=50 ;;
  *) echo "ERROR: plan must be solo, team or brokerage (got '${PLAN}')" >&2; exit 2 ;;
esac

echo ""
echo "→ Generated team ID: $TEAM_ID"

# ── Step 1: Create per-team webhook HMAC secret in Secrets Manager ────────────
echo "→ Creating webhook secret..."
aws secretsmanager create-secret \
  --name "leadpulse/webhook/${TEAM_ID}" \
  --region "$REGION" \
  --secret-string "{\"hmac_secret\":\"${HMAC_SECRET}\"}" \
  --output table \
  --query "{Name:Name,ARN:ARN}"

# ── Step 2: Write team record to DynamoDB ─────────────────────────────────────
# Same item shape stripe_webhook writes on checkout (verify.mjs
# buildTenantMetadataItem): every Lambda reads the tenant at
# PK = "TEAM#<team_id>", SK = "METADATA" (dashboard/index.mjs, ingest/index.mjs,
# ai/index.mjs, fub_lead_worker/index.mjs). A row keyed by the bare team id is
# invisible to all of them. onboarding_complete is true because this script
# creates the broker's Cognito user itself (no post-checkout onboarding screen).
# Conditional put: never overwrite an existing tenant.
echo "→ Writing team record to DynamoDB (${TABLE_NAME})..."
aws dynamodb put-item \
  --table-name "$TABLE_NAME" \
  --region "$REGION" \
  --condition-expression "attribute_not_exists(PK)" \
  --item "$(cat <<JSON
{
  "PK":                  {"S": "TEAM#${TEAM_ID}"},
  "SK":                  {"S": "METADATA"},
  "team_id":             {"S": "${TEAM_ID}"},
  "subscription_status": {"S": "active"},
  "onboarding_complete": {"BOOL": true},
  "plan":                {"S": "${PLAN}"},
  "max_agents":          {"N": "${MAX_AGENTS}"},
  "ai_persona_name":     {"S": "${AI_PERSONA_NAME}"},
  "brokerage_name":      {"S": "${BROKERAGE_NAME}"},
  "agent_name":          {"S": "${AGENT_NAME}"},
  "crm_type":            {"S": "${CRM_TYPE}"},
  "twilio_number":       {"S": "${TWILIO_NUMBER}"},
  "created_at":          {"N": "${CREATED_AT_MS}"},
  "updated_at":          {"N": "${CREATED_AT_MS}"}
}
JSON
)"

# ── Step 3: Create Cognito broker user ────────────────────────────────────────
echo "→ Creating Cognito broker user (${BROKER_EMAIL})..."
aws cognito-idp admin-create-user \
  --user-pool-id "$BROKER_POOL_ID" \
  --username "$BROKER_EMAIL" \
  --region "$REGION" \
  --message-action SUPPRESS \
  --user-attributes \
    Name=email,Value="${BROKER_EMAIL}" \
    Name=email_verified,Value=true \
    "Name=custom:team_id,Value=${TEAM_ID}" \
    "Name=custom:role,Value=broker" \
  --output text \
  --query "User.UserStatus"

# Set permanent password immediately — broker can log in without a forced reset
echo "→ Setting permanent password..."
aws cognito-idp admin-set-user-password \
  --user-pool-id "$BROKER_POOL_ID" \
  --username "$BROKER_EMAIL" \
  --region "$REGION" \
  --password "$BROKER_PASSWORD" \
  --permanent

# ── Summary ───────────────────────────────────────────────────────────────────
WEBHOOK_URL="${API_ENDPOINT}/v1/webhook/ingest/${TEAM_ID}"

echo ""
echo "════════════════════════════════════════════════════════"
echo "  TENANT ONBOARDING COMPLETE"
echo "════════════════════════════════════════════════════════"
echo "  Team ID:        ${TEAM_ID}"
echo "  Brokerage:      ${BROKERAGE_NAME}"
echo "  Plan:           ${PLAN}"
echo "  Broker email:   ${BROKER_EMAIL}"
echo "  Broker pool:    ${BROKER_POOL_ID}"
echo ""
echo "  Webhook URL:    ${WEBHOOK_URL}"
echo "  HMAC secret:    ${HMAC_SECRET}"
echo ""
echo "  Give the broker:"
echo "    Login:        ${BROKER_EMAIL}"
echo "    Password:     (as entered)"
echo "    Webhook URL:  ${WEBHOOK_URL}"
echo "    HMAC secret:  ${HMAC_SECRET}"
echo "════════════════════════════════════════════════════════"
echo "  ⚠  Save the HMAC secret — it will not be shown again."
echo "════════════════════════════════════════════════════════"
