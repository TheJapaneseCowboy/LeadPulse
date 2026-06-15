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
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:aws:logs:${var.aws_region}:*:log-group:/aws/lambda/${local.prefix}-session_exchange:*"
      },
      # De-hard-coded → per-env resources (the literals targeted the pre-rename
      # cognito secret / KMS key / broker pool, which differ per environment).
      {
        Sid      = "ReadCognitoSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.cognito.arn
      },
      {
        Sid      = "KMSDecrypt"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = aws_kms_key.main.arn
      },
      {
        Sid      = "GlobalSignOut"
        Effect   = "Allow"
        Action   = "cognito-idp:AdminUserGlobalSignOut"
        Resource = aws_cognito_user_pool.brokers.arn
      }
    ]
  })
}