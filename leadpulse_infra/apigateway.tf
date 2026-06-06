# ─────────────────────────────────────────────────────────────────────────────
# API Gateway (HTTP API v2)
#
# Two route groups:
#   1. Webhook routes — no JWT auth. HMAC/Twilio signature validated in Lambda.
#   2. Dashboard routes — Lambda authorizer (validates either Cognito pool,
#      enforces broker vs agent route restrictions per Security Spec §4).
#
# HTTP API chosen over REST API: ~70% cheaper per request for pure webhook
# routing. Switch to REST API if request validation models or usage plans are
# needed later.
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_apigatewayv2_api" "main" {
  name          = "${local.prefix}-api"
  protocol_type = "HTTP"
  description   = "LeadPulse AI — webhook receiver + dashboard data API."
  cors_configuration {
    allow_origins = ["https://appointmentturn.com", "https://www.appointmentturn.com"]
    allow_methods = ["POST", "OPTIONS"]
    allow_headers = ["content-type"]
  }
}

# ── Lambda Authorizer ─────────────────────────────────────────────────────────
resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id                            = aws_apigatewayv2_api.main.id
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.fn["authorizer"].invoke_arn
  identity_sources                  = ["$request.header.Authorization"]
  name                              = "${local.prefix}-jwt-authorizer"
  authorizer_payload_format_version = "2.0"
  enable_simple_responses           = true
  # Cache auth result for 5 min (same session = same claims).
  authorizer_result_ttl_in_seconds  = 300
}

resource "aws_lambda_permission" "apigw_authorizer" {
  statement_id  = "AllowAPIGWAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["authorizer"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# ── Integrations ──────────────────────────────────────────────────────────────
resource "aws_apigatewayv2_integration" "ingest" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["ingest"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "dashboard" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["dashboard"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "stripe" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["stripe_webhook"].invoke_arn
  payload_format_version = "2.0"
}

# ── Webhook routes (no auth — validated by Lambda code) ───────────────────────
resource "aws_apigatewayv2_route" "ingest_lead" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/ingest/{teamId}"
  target    = "integrations/${aws_apigatewayv2_integration.ingest.id}"
}

resource "aws_apigatewayv2_route" "ingest_twilio" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/twilio"
  target    = "integrations/${aws_apigatewayv2_integration.ingest.id}"
}

resource "aws_apigatewayv2_route" "stripe" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/stripe"
  target    = "integrations/${aws_apigatewayv2_integration.stripe.id}"
}

# ── Dashboard routes (all require JWT authorizer) ─────────────────────────────
locals {
  dashboard_routes = [
    "GET /v1/leads",
    "GET /v1/leads/mine",
    "POST /v1/leads/claim",
    "GET /v1/dashboard/me",
    "GET /v1/agents",
    "POST /v1/agents",
    "DELETE /v1/agents/{agentId}",
    "GET /v1/billing",
    "POST /v1/billing",
    "PUT /v1/config/crm",
    "GET /v1/lpp/scores",
    "GET /v1/appointments",
  ]
}

resource "aws_apigatewayv2_route" "dashboard" {
  for_each           = toset(local.dashboard_routes)
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.dashboard.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

# ── Stage ─────────────────────────────────────────────────────────────────────
resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.main.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit   = 100
    throttling_rate_limit    = 50
    detailed_metrics_enabled = true
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.apigw.arn
    format = jsonencode({
      requestId      = "$context.requestId"
      routeKey       = "$context.routeKey"
      status         = "$context.status"
      ip             = "$context.identity.sourceIp"
      responseLength = "$context.responseLength"
      integError     = "$context.integrationErrorMessage"
      authError      = "$context.authorizer.error"
    })
  }
}

resource "aws_cloudwatch_log_group" "apigw" {
  name              = "/aws/apigateway/${local.prefix}"
  retention_in_days = var.lambda_log_retention_days
}

# ── Lambda permissions ─────────────────────────────────────────────────────────
resource "aws_lambda_permission" "apigw_ingest" {
  statement_id  = "AllowAPIGWIngest"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["ingest"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

resource "aws_lambda_permission" "apigw_dashboard" {
  statement_id  = "AllowAPIGWDashboard"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["dashboard"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

resource "aws_lambda_permission" "apigw_stripe" {
  statement_id  = "AllowAPIGWStripe"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["stripe_webhook"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# ── Checkout Integration ───────────────────────────────────────────────
resource "aws_apigatewayv2_integration" "checkout" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["checkout"].invoke_arn
  payload_format_version = "2.0"
}

# ── Checkout Route (No Auth Required) ──────────────────────────────────
resource "aws_apigatewayv2_route" "checkout" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/checkout/session"
  target    = "integrations/${aws_apigatewayv2_integration.checkout.id}"
}

# ── Checkout Lambda Permission ─────────────────────────────────────────
resource "aws_lambda_permission" "apigw_checkout" {
  statement_id  = "AllowAPIGWCheckout"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["checkout"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# ─────────────────────────────────────────────────────────────────────────────
# NEW: Custom Domain & API Mapping Setup
# ─────────────────────────────────────────────────────────────────────────────

# 1. Fetch the existing ACM certificate you already validated
data "aws_acm_certificate" "api_cert" {
  domain   = "appointmentturn.com"
  statuses = ["ISSUED"]
}

# 2. Define the Custom Domain Name in API Gateway with TLS 1.2
resource "aws_apigatewayv2_domain_name" "api" {
  domain_name = "api.appointmentturn.com"

  domain_name_configuration {
    certificate_arn = data.aws_acm_certificate.api_cert.arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

# 3. Map the Custom Domain to your HTTP API's $default stage
resource "aws_apigatewayv2_api_mapping" "api" {
  api_id      = aws_apigatewayv2_api.main.id
  domain_name = aws_apigatewayv2_domain_name.api.id
  stage       = aws_apigatewayv2_stage.default.id
}