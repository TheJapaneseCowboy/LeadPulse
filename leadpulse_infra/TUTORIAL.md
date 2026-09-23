  # LeadPulse AI — Deployment Tutorial

Complete guide from zero to a running multi-tenant AI ISA platform on AWS.

---

## Prerequisites

- AWS CLI configured with an IAM user/role that has admin access (or the scoped permissions below).
- Terraform >= 1.6 installed (`terraform -version`).
- Node.js 20 installed (`node --version`).
- A Twilio account with a phone number and 10DLC campaign registered.
- An Anthropic API key.
- A Stripe account.

---

## Step 1 — Install the authorizer dependency

The Lambda authorizer uses the `jose` npm package for JWKS-based JWT verification.
Run this **before** `terraform apply`:

```bash
cd lambda_src/authorizer
npm install
cd ../..
```

Terraform zips the `lambda_src/authorizer/` directory including `node_modules/`.

---

## Step 2 — Configure variables

```bash
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your region, email, domain, etc.
```

Leave `ses_domain` empty on first apply if you haven't set up a sending domain yet.

---

## Step 3 — First apply

```bash
terraform init
terraform plan    # Review — no surprises.
terraform apply
```

The apply takes approximately 4–6 minutes. Outputs are printed at the end.

---

## Step 4 — Load real secrets

Terraform creates secret containers with `REPLACE_ME` placeholders.
Replace them now (none of these values ever touch your repo or Terraform state):

```bash
# Twilio
aws secretsmanager put-secret-value \
  --secret-id leadpulse/twilio/main \
  --secret-string '{"account_sid":"ACxxx","auth_token":"xxx","messaging_service_sid":"MGxxx"}'

# Anthropic
aws secretsmanager put-secret-value \
  --secret-id leadpulse/anthropic/main \
  --secret-string '{"c_key":"sk-ant-xxx"}'

# Stripe
aws secretsmanager put-secret-value \
  --secret-id leadpulse/stripe/main \
  --secret-string '{"secret_key":"sk_live_xxx","webhook_signing_secret":"whsec_xxx"}'

# Follow Up Boss (if using)
aws secretsmanager put-secret-value \
  --secret-id leadpulse/crm/followupboss \
  --secret-string '{"api_key":"xxx","oauth_client_secret":"xxx"}'

# Sierra Interactive (if using)
aws secretsmanager put-secret-value \
  --secret-id leadpulse/crm/sierra \
  --secret-string '{"api_key":"xxx","webhook_secret":"xxx"}'

# JWT claim-token signing key (generate a strong random string)
JWT_KEY=$(openssl rand -hex 32)
aws secretsmanager put-secret-value \
  --secret-id leadpulse/jwt/signing \
  --secret-string "{\"private_key\":\"$JWT_KEY\"}"
```

---

## Step 5 — Configure Twilio

1. In your Twilio console, go to the phone number settings.
2. Set the **Messaging webhook** to the `twilio_inbound_webhook` output URL.
3. Register a 10DLC campaign (required for A2P messaging in the US).

---

## Step 6 — Configure Stripe

1. In Stripe Dashboard → Developers → Webhooks → Add endpoint.
2. Use the `stripe_webhook_url` output as the endpoint URL.
3. Subscribe to: `customer.subscription.created`, `.updated`, `.deleted`, `invoice.payment_failed`.

---

## Step 7 — Onboard your first tenant

Each paying customer (broker) gets a unique team ID and webhook secret.

```bash
TEAM_ID="TEAM-$(openssl rand -hex 8)"

# Create the webhook HMAC secret for this team.
HMAC_SECRET=$(openssl rand -hex 32)
aws secretsmanager create-secret \
  --name "leadpulse/webhook/$TEAM_ID" \
  --secret-string "{\"hmac_secret\":\"$HMAC_SECRET\"}"

# Create the team record in DynamoDB.
TABLE=$(terraform output -raw dynamodb_table_name)
aws dynamodb put-item \
  --table-name "$TABLE" \
  --item "{
    \"PK\":                  {\"S\": \"$TEAM_ID\"},
    \"SK\":                  {\"S\": \"METADATA\"},
    \"subscription_status\": {\"S\": \"active\"},
    \"plan\":                {\"S\": \"team\"},
    \"ai_persona_name\":     {\"S\": \"Sarah\"},
    \"brokerage_name\":      {\"S\": \"Your Brokerage\"},
    \"crm_type\":            {\"S\": \"follow_up_boss\"},
    \"twilio_number\":       {\"S\": \"+1XXXXXXXXXX\"}
  }"

# Broker Cognito account.
BROKER_POOL=$(terraform output -raw broker_user_pool_id)
aws cognito-idp admin-create-user \
  --user-pool-id "$BROKER_POOL" \
  --username broker@example.com \
  --user-attributes \
    Name=email,Value=broker@example.com \
    Name=email_verified,Value=true \
    "Name=custom:team_id,Value=$TEAM_ID" \
    "Name=custom:role,Value=broker"

echo "Webhook URL: $(terraform output -raw api_endpoint)/v1/webhook/ingest/$TEAM_ID"
echo "HMAC secret: $HMAC_SECRET"
```

Give the broker the webhook URL and HMAC secret to configure in Zillow / their lead source.

---

## Step 8 — Confirm TCPA

Before sending any real messages:
1. Ensure every lead source sends `"opted_in": true` in the webhook payload.
2. Register your Twilio number under a 10DLC campaign.
3. Consult a TCPA attorney — budget $500–$1,500 for a compliance review.

---

## Step 9 — DNS records (SES)

If you set `ses_domain`, add the CNAME records from the `ses_dkim_cnames` output to your DNS:

```bash
terraform output ses_dkim_cnames
```

---

## Step 10 — Deploy the React dashboard

```bash
# In your React project (shadcn/ui + Vite):
npm run build
aws s3 sync ./dist s3://$(terraform output -raw dashboard_bucket) --delete
# CloudFront cache invalidation:
DIST=$(terraform output -raw dashboard_url | sed 's|https://||' | cut -d/ -f1)
aws cloudfront create-invalidation --distribution-id DIST_ID --paths "/*"
```

---

## Ongoing operations

### Rotate a per-team webhook secret
```bash
TEAM_ID="TEAM-xxx"
NEW_SECRET=$(openssl rand -hex 32)
aws secretsmanager put-secret-value \
  --secret-id "leadpulse/webhook/$TEAM_ID" \
  --secret-string "{\"hmac_secret\":\"$NEW_SECRET\"}"
# Tell the customer to update their webhook config with the new secret.
```

### Disable a Lambda (incident response)
```bash
# Security Spec §12: set reserved concurrency to 0 to stop processing.
aws lambda put-function-concurrency \
  --function-name leadpulse-prod-ai \
  --reserved-concurrent-executions 0
# Re-enable:
aws lambda delete-function-concurrency --function-name leadpulse-prod-ai
```

### Check DLQ depth
```bash
aws sqs get-queue-attributes \
  --queue-url $(terraform output -raw lead_queue_url | sed 's/lead-queue/lead-dlq/') \
  --attribute-names ApproximateNumberOfMessages
```

### Redrive a DLQ (runbook)

Every SQS consumer has a DLQ and a depth alarm (`<prefix>-lead-dlq-depth`,
`-escalation-dlq-depth`, `-fub-events-dlq-depth`, `-billing-cleanup-dlq-depth`,
`-archiver-dlq-depth`). Order of operations when one fires:

1. **Read before you redrive.** Pull one message and the matching consumer log
   (`AI_FAIL`, `BILLING_CLEANUP_ERROR`, `NUMBER_RELEASE_ERROR`, archiver
   `SequenceNumber`). A message in a DLQ was already attempted `maxReceiveCount`
   times (5 / 3 / 5 / 12); redriving without fixing the cause just repeats that.
   ```bash
   aws sqs receive-message --queue-url <dlq-url> --max-number-of-messages 1 --visibility-timeout 0
   ```
2. **Fix the cause** (secret value, IAM, upstream outage over), deploy if needed.
3. **Redrive** with the SQS console "Start DLQ redrive" (source queue = the
   original queue) or the API:
   ```bash
   aws sqs start-message-move-task --source-arn <dlq-arn> --destination-arn <queue-arn>
   ```
4. **Know the duplicate risk per queue before step 3.**
   - `lead-queue` → `ai`: the AI turn is idempotent per SQS message
     (`AITURN#<messageId>` marker). A message whose SMS was already sent is
     acknowledged as `AI_TURN_ALREADY_SENT`; one whose marker was released is
     re-run in full. A redrive therefore never double-texts a lead, but it does
     re-run Anthropic for messages that failed before the send.
   - `escalation-queue` → `escalation`: idempotent on `routing_status`; a redrive
     of a claimed lead is a no-op, an unclaimed one re-notifies (intended).
   - `fub-events-queue` → `fub_lead_worker`: idempotent (`FUBDEDUP#` marker).
   - `billing-cleanup` → `billing_cleanup`: idempotent (Stripe 404/already-canceled
     and Twilio 404 count as done).
   - `archiver-dlq`: not an SQS redrive — replay the window with
     `tooling_test_scripts/backfill_archive.mjs` (deterministic S3 keys).
5. **Poison messages** (unparseable body) are logged `*_POISON` and dropped by the
   consumer; delete them from the DLQ by hand rather than redriving.

---

## Security checklist (pre-launch gate from Security Spec §11)

Run through this before accepting real customer data:

- [ ] `terraform output secret_arns` — confirm all 6 secrets have real values (not REPLACE_ME)
- [ ] Lambda env vars contain NO secrets — verify with `aws lambda get-function-configuration`
- [ ] Twilio 10DLC campaign registered
- [ ] TCPA attorney review complete
- [ ] Test: send webhook with invalid HMAC → confirm 401 returned
- [ ] Test: send webhook with `opted_in: false` → confirm no SMS sent
- [ ] Test: broker A JWT cannot read broker B leads (cross-tenant isolation)
- [ ] Test: agent JWT on broker-only route (`GET /v1/lpp/scores`) → confirm 403
- [ ] Confirm `alert_email` receives a test SNS notification
- [ ] Confirm CloudTrail trail is active (`aws cloudtrail get-trail-status`)
- [ ] Budget alert emails confirmed received at $50 threshold

---

## Architecture summary

```
Lead source (Zillow / Facebook / Website)
    │  POST /v1/webhook/ingest/{teamId}
    ▼
API Gateway (HTTP API v2)
    │  HMAC-SHA256 validated in Ingest Lambda
    ▼
Ingest Lambda ──► SQS lead-queue
    (TCPA gate, dedup, subscription check)
                         │
                         ▼
                    AI Lambda (SQS consumer)
                    Claude Haiku / Sonnet
                    Output filter (blocks phone/email leaks)
                         │
              ┌──────────┴───────────┐
              ▼                     ▼
        Routing Lambda         CRM Sync Lambda
        (LPP engine)           (FUB / Sierra)
              │
              ▼
        SQS escalation-queue (DelaySeconds=180)
              │
              ▼
        Escalation Lambda
        (LPP score updates, failover blast)

Dashboard API ──► (assumes tenant-scoped role with LeadingKeys)
Cognito (2 pools: brokers + agents) ──► Lambda authorizer
```
