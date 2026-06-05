read -p "Enter AI_persona_name" p_ai_persona_name
read -p "Enter Broakerage name" p_brokerage_name
read -p "Enter Agent name" p_agent_name

# Generate a team ID
TEAM_ID="TEAM-$(openssl rand -hex 8)"

# Create the webhook HMAC secret for this team
HMAC=$(openssl rand -hex 32)
aws secretsmanager create-secret \
  --name "leadpulse/webhook/$TEAM_ID" \
  --secret-string "{\"hmac_secret\":\"$HMAC\"}"

# Create the team record in DynamoDB
TABLE=$(terraform output -raw dynamodb_table_name)
aws dynamodb put-item \
  --table-name "leadpulse-dev-master" \
  --item "{
    \"PK\":                  {\"S\": \"$TEAM_ID\"},
    \"SK\":                  {\"S\": \"METADATA\"},
    \"subscription_status\": {\"S\": \"active\"},
    \"plan\":                {\"S\": \"team\"},
    \"ai_persona_name\":     {\"S\": \"Sarah\"},
    \"brokerage_name\":      {\"S\": \"Your Brokerage Name\"},
    \"agent_name\":          {\"S\": \"Your Agent Name\"},
    \"crm_type\":            {\"S\": \"follow_up_boss\"},
    \"twilio_number\":       {\"S\": \"+19569556436\"}
  }"

echo "Your team ID: $TEAM_ID"
echo "Your webhook URL: $(terraform output -raw api_endpoint)/v1/webhook/ingest/$TEAM_ID"
echo "Your HMAC secret: $HMAC"



