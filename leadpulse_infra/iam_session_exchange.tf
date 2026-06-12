resource "aws_iam_role" "session_exchange" {
  name               = "${local.prefix}-session-exchange"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "session_exchange" {
  name = "${local.prefix}-session-exchange-policy"
  role = aws_iam_role.session_exchange.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Logs"
        Effect = "Allow"
        Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:aws:logs:${var.aws_region}:*:log-group:/aws/lambda/${local.prefix}-session_exchange:*"
      },
      {
        Sid    = "ReadCognitoSecret"
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:us-east-1:761103827023:secret:leadpulse/cognito/main-G5NEuS"
      },
      {
        Sid    = "KMSDecrypt"
        Effect = "Allow"
        Action = ["kms:Decrypt"]
        Resource = "arn:aws:kms:us-east-1:761103827023:key/a7579e31-e12f-4541-a8ca-81b6cbeb162f"
      },
      {
  "Sid": "GlobalSignOut",
  "Effect": "Allow",
  "Action": "cognito-idp:AdminUserGlobalSignOut",
  "Resource": "arn:aws:cognito-idp:us-east-1:761103827023:userpool/us-east-1_08wgmsq4E"
}
    ]
  })
}