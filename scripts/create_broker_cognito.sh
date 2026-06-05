read -p "Enter username(email):  " p_username
read -p "Enter Team ID:  " TEAM_ID

BROKER_POOL=us-east-1_08wgmsq4E
#us-east-1_08wgmsq4E == user_pool_broaker_id
#BROKER_POOL=$(terraform output -raw us-east-1_08wgmsq4E)

aws cognito-idp admin-create-user \
  --user-pool-id "$BROKER_POOL" \
  --username "$p_username" \
  --user-attributes \
    Name=email,Value="$p_username" \
    Name=email_verified,Value=true \
    "Name=custom:team_id,Value=$TEAM_ID" \
    "Name=custom:role,Value=broker"
