#!/usr/bin/env bash
# =============================================================================
# release_evidence.sh — READ-ONLY release evidence for one environment.
#
# Answers, from the account, the questions a release review needs and that a
# cloud session cannot see: which commit each pipeline stage last ran, when
# each Lambda was last deployed, whether the delivery-status and claim routes
# are deployed with the expected authorizers, whether the delivery alarm has
# any subscriber, and whether any delivery callback has been recorded.
#
# Nothing here writes. Output is plain text you can paste into a report; it
# prints no secret values (only secret KEY NAMES, so the presence of
# primary_profile_sid / messaging_service_sid can be stated without exposing them).
#
# Usage:  tooling_test_scripts/release_evidence.sh <dev|prod> [expected-commit-sha]
# Needs:  AWS CLI with read rights (codepipeline, lambda, apigatewayv2,
#         cloudwatch, sns, logs, secretsmanager:DescribeSecret + GetSecretValue
#         for the key-name listing only).
# =============================================================================
set -euo pipefail

ENV="${1:-}"; EXPECT_SHA="${2:-}"
case "$ENV" in dev|prod) ;; *) echo "usage: $0 <dev|prod> [expected-commit-sha]" >&2; exit 2;; esac
REGION="${AWS_REGION:-us-east-1}"
PREFIX="leadpulse-${ENV}"
PIPELINE="${PIPELINE_NAME:-leadpulse-cicd-pipeline}"
SECRET_NS=$([[ "$ENV" == "prod" ]] && echo "leadpulse" || echo "leadpulse/${ENV}")
aws() { command aws --region "$REGION" --output json "$@"; }

echo "== release evidence: env=${ENV} region=${REGION} at $(date -u +%FT%TZ)"
[[ -n "$EXPECT_SHA" ]] && echo "== expected commit: ${EXPECT_SHA}"

echo; echo "-- 1. pipeline stages (latest execution per stage, with source revision)"
aws codepipeline get-pipeline-state --name "$PIPELINE" \
  | jq -r '.stageStates[] | "\(.stageName)\t\(.latestExecution.status // "n/a")\t\(.latestExecution.pipelineExecutionId // "n/a")"' \
  | column -t -s $'\t'
echo "-- 1b. last 5 pipeline executions (id, status, started, commit)"
aws codepipeline list-pipeline-executions --pipeline-name "$PIPELINE" --max-items 5 \
  | jq -r '.pipelineExecutionSummaries[] | "\(.pipelineExecutionId)\t\(.status)\t\(.startTime)\t\(.sourceRevisions[0].revisionId // "?")"' \
  | column -t -s $'\t'
if [[ -n "$EXPECT_SHA" ]]; then
  LAST_OK=$(aws codepipeline list-pipeline-executions --pipeline-name "$PIPELINE" --max-items 20 \
    | jq -r --arg sha "$EXPECT_SHA" '[.pipelineExecutionSummaries[] | select(.sourceRevisions[0].revisionId == $sha)] | .[0] | "\(.status // "none")"')
  echo "-- execution for ${EXPECT_SHA}: ${LAST_OK}"
fi

echo; echo "-- 2. Lambda deployment times and code hashes (${PREFIX}-*)"
for fn in ai ingest routing escalation dashboard stripe_webhook fub_lead_worker outbox_flush; do
  aws lambda get-function-configuration --function-name "${PREFIX}-${fn}" \
    | jq -r --arg fn "$fn" '"\($fn)\t\(.LastModified)\t\(.CodeSha256[0:12])\tenv:\(.Environment.Variables | keys | map(select(. == "API_BASE_URL" or . == "APP_BASE_URL")) | join(","))"'
done | column -t -s $'\t'

echo; echo "-- 3. API routes of interest (authorization must be NONE on the three public ones)"
API_ID=$(aws apigatewayv2 get-apis | jq -r --arg n "${PREFIX}-api" '.Items[] | select(.Name | contains($n)) | .ApiId' | head -1)
echo "api id: ${API_ID}"
aws apigatewayv2 get-routes --api-id "$API_ID" \
  | jq -r '.Items[] | select(.RouteKey | test("twilio/status|leads/claim|webhook/stripe|webhook/fub")) | "\(.RouteKey)\t\(.AuthorizationType)"' \
  | column -t -s $'\t'

echo; echo "-- 4. delivery-failure alarm and who is notified"
aws cloudwatch describe-alarms --alarm-names "${PREFIX}-sms-delivery-failed" \
  | jq -r '.MetricAlarms[] | "state=\(.StateValue)\tactions=\(.AlarmActions | length)\tupdated=\(.StateUpdatedTimestamp)"'
TOPIC=$(aws sns list-topics | jq -r --arg n "${PREFIX}-alerts" '.Topics[] | select(.TopicArn | endswith($n)) | .TopicArn' | head -1)
echo "topic: ${TOPIC}"
SUBS=$(aws sns list-subscriptions-by-topic --topic-arn "$TOPIC" | jq -r '.Subscriptions[] | "\(.Protocol)\t\(.SubscriptionArn)"')
if [[ -z "$SUBS" ]]; then echo "NO SUBSCRIBERS: the alarm notifies nobody (alert_email empty in ${ENV}.tfvars)"; else echo "$SUBS" | sed 's/arn:aws:sns:[^ ]*:[0-9]*://'; fi
echo "(a 'PendingConfirmation' ARN means the e-mail confirmation link was not clicked yet)"

echo; echo "-- 5. delivery-status callbacks recorded in the last 7 days (ingest log)"
START=$(( ($(date -u +%s) - 7*86400) * 1000 ))
for ev in SMS_DELIVERY_STATUS SMS_DELIVERY_FAILED SMS_DELIVERY_STATUS_STALE TWILIO_SIG_FAIL; do
  n=$(aws logs filter-log-events --log-group-name "/aws/lambda/${PREFIX}-ingest" --start-time "$START" \
        --filter-pattern "{ \$.event = \"${ev}\" }" --max-items 200 | jq '.events | length')
  echo "${ev}: ${n}"
done

echo; echo "-- 6. Twilio secret: which KEYS exist (values never printed)"
aws secretsmanager get-secret-value --secret-id "${SECRET_NS}/twilio/main" \
  | jq -r '.SecretString | fromjson | keys | join(", ")'
echo "needed for registration: primary_profile_sid ; needed for checkout attach: messaging_service_sid"

echo; echo "-- 7. SQS: lead queue + DLQ depth"
for q in lead-queue lead-dlq; do
  URL=$(aws sqs get-queue-url --queue-name "${PREFIX}-${q}" | jq -r .QueueUrl)
  aws sqs get-queue-attributes --queue-url "$URL" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible \
    | jq -r --arg q "$q" '"\($q)\tvisible=\(.Attributes.ApproximateNumberOfMessages)\tin-flight=\(.Attributes.ApproximateNumberOfMessagesNotVisible)"'
done
echo; echo "== done (read-only)"
