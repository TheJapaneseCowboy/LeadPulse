# ─────────────────────────────────────────────────────────────────────────────
# API Gateway (HTTP API v2)
# ─────────────────────────────────────────────────────────────────────────────

resource "aws_apigatewayv2_api" "main" {
  name          = "${local.prefix}-api"
  protocol_type = "HTTP"
  description   = "LeadPulse AI — webhook receiver + dashboard data API."
  # PATCH is allowed for the team roster rotation toggle (PATCH /v1/agents/{agentId});
  # without it the browser preflight fails and the switch on team.html never fires.
  cors_configuration {
    allow_origins     = local.cors_origins # prod: 3 origins (unchanged); staging: its own dashboard origin
    allow_methods     = ["POST", "OPTIONS", "GET", "PUT", "PATCH", "DELETE"]
    allow_headers     = ["content-type", "authorization", "x-webhook-signature"]
    allow_credentials = true
  }
}

# ── Stage & Logging ──────────────────────────────────────────────────────────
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

# ── Custom Domain & API Mapping ──────────────────────────────────────────────
# (Removed the dead `data "aws_acm_certificate" "api_cert"` lookup — it was never
# referenced and it requires an already-ISSUED cert, which fails a fresh build
# where the managed cert is still validating. The domain below uses the managed
# aws_acm_certificate(_validation).cert resource directly.)
resource "aws_apigatewayv2_domain_name" "api" {
  domain_name = local.api_host # prod: api.appointmentturn.com ; staging: api.staging.appointmentturn.com
  domain_name_configuration {
    # validated ARN == .cert.arn (prod zero-diff) but forces DNS validation to
    # finish first, which matters on staging's first apply.
    certificate_arn = aws_acm_certificate_validation.cert.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

resource "aws_apigatewayv2_api_mapping" "api" {
  api_id      = aws_apigatewayv2_api.main.id
  domain_name = aws_apigatewayv2_domain_name.api.id
  stage       = aws_apigatewayv2_stage.default.id
}

# ── Lambda Authorizer ─────────────────────────────────────────────────────────
resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id                            = aws_apigatewayv2_api.main.id
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.fn["authorizer"].invoke_arn
  identity_sources                  = []
  name                              = "${local.prefix}-jwt-authorizer"
  authorizer_payload_format_version = "2.0"
  enable_simple_responses           = true
  authorizer_result_ttl_in_seconds  = 0
}

# ── Integrations (The bridges to your Lambdas) ───────────────────────────────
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

resource "aws_apigatewayv2_integration" "checkout" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["checkout"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "waitlist" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["waitlist"].invoke_arn
  payload_format_version = "2.0"
}

# ── Public Routes (No Auth Required) ─────────────────────────────────────────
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

# Twilio per-message delivery-status callback (statusCallback on every real
# send). Public route; Twilio signature is validated in-handler. Same ingest
# integration + invoke permission (apigw_invoke covers every route).
resource "aws_apigatewayv2_route" "ingest_twilio_status" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/twilio/status"
  target    = "integrations/${aws_apigatewayv2_integration.ingest.id}"
}

# KAN-59/60/61: Twilio voice webhook → missed-call text-back. Public route;
# Twilio signature is validated in-handler (same pattern as the SMS webhook).
resource "aws_apigatewayv2_integration" "missed_call" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["missed_call"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "missed_call_voice" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/twilio/voice"
  target    = "integrations/${aws_apigatewayv2_integration.missed_call.id}"
}

resource "aws_apigatewayv2_route" "stripe" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/stripe"
  target    = "integrations/${aws_apigatewayv2_integration.stripe.id}"
}

resource "aws_apigatewayv2_route" "checkout" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/checkout/session"
  target    = "integrations/${aws_apigatewayv2_integration.checkout.id}"
}

# ── Onboarding (public — the user is not logged in yet; trust = paid Stripe session) ──
resource "aws_apigatewayv2_integration" "onboarding" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["onboarding"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "onboarding_start" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/onboarding/start"
  target    = "integrations/${aws_apigatewayv2_integration.onboarding.id}"
}

resource "aws_apigatewayv2_route" "onboarding_complete" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/onboarding/complete"
  target    = "integrations/${aws_apigatewayv2_integration.onboarding.id}"
}

resource "aws_apigatewayv2_route" "waitlist" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/waitlist"
  target    = "integrations/${aws_apigatewayv2_integration.waitlist.id}"
}

# Public founders-remaining counter for the marketing site's scarcity card.
resource "aws_apigatewayv2_route" "waitlist_founders" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/waitlist/founders"
  target    = "integrations/${aws_apigatewayv2_integration.waitlist.id}"
}

# ── Dashboard Routes (JWT Auth Required) ─────────────────────────────────────
locals {
  dashboard_routes = [
    "GET /v1/leads",
    "GET /v1/leads/mine",
    "GET /v1/leads/archive",         # KAN-69: archived (>180d) leads list
    "GET /v1/leads/archive/{phone}", # KAN-69: archived lead detail + transcript
    "POST /v1/leads/claim",
    "POST /v1/leads/{leadId}/resume", # lift a human-takeover pause (broker)
    "GET /v1/leads/{leadId}",         # lead detail drawer: transcript, appointment, pause, agent (broker)
    "GET /v1/dashboard/me",
    "GET /v1/agents",
    "POST /v1/agents",
    "POST /v1/agents/import",     # team roster: import FUB users (GET /v1/users)
    "PATCH /v1/agents/{agentId}", # team roster: in-rotation toggle / contact fields
    "DELETE /v1/agents/{agentId}",
    "PUT /v1/team/profile", # brokerage / agent / persona names the AI prompt reads
    "POST /v1/team/mock",   # dev real/mock switch opt-in (dashboard/mock_view.mjs); 404 in prod
    "GET /v1/billing",
    "POST /v1/billing",
    "PUT /v1/config/crm",
    "GET /v1/config/fub-intake", # FUB intake allowlist: which lead sources/tags the AI may text (dashboard/intake_rules.mjs)
    "PUT /v1/config/fub-intake", # audited update, broker = actor; default-deny until set
    "GET /v1/lpp/scores",
    "GET /v1/appointments",
    "GET /v1/team/status",
    "GET /v1/team/registration",  # A2P 10DLC business texting registration (dashboard/registration.mjs)
    "POST /v1/team/registration", # save draft | submit | resubmit
    "GET /v1/metrics",
    "POST /v1/account/delete"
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

# ── One-tap claim from the SMS link (public, POST only) ──────────────────────
# Roster agents have no Cognito session, so the signed 180 s claim token in the
# link is the credential; the dashboard Lambda verifies it in-handler
# (lambda_src/dashboard/claim.mjs) and the page is code/dashboard/claim.html.
# Same integration as the dashboard routes → aws_lambda_permission.apigw_invoke
# ["dashboard"] already covers it (source_arn is /*/*). A GET never claims.
resource "aws_apigatewayv2_route" "leads_claim_token" {
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = "POST /v1/leads/claim/token"
  target             = "integrations/${aws_apigatewayv2_integration.dashboard.id}"
  authorization_type = "NONE"
}

# ── Lambda Permissions (Allows API Gateway to invoke functions) ──────────────
locals {
  # Map integration names to their corresponding Lambda function keys
  apigw_lambdas = {
    authorizer       = "authorizer"
    ingest           = "ingest"
    dashboard        = "dashboard"
    stripe           = "stripe_webhook"
    checkout         = "checkout"
    waitlist         = "waitlist"
    session_exchange = "session_exchange"
    fub_oauth_init   = "fub_oauth_init"
    onboarding       = "onboarding"
    missed_call      = "missed_call" # KAN-59/60/61
  }
}

resource "aws_lambda_permission" "apigw_invoke" {
  for_each      = local.apigw_lambdas
  statement_id  = "AllowAPIGWInvoke-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn[each.value].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# Route: POST /v1/integrations/fub/api-key (store FUB API key)
resource "aws_apigatewayv2_route" "fub_api_key_store" {
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = "POST /v1/integrations/fub/api-key"
  target             = "integrations/${aws_apigatewayv2_integration.fub_api_key_store.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

resource "aws_apigatewayv2_integration" "fub_api_key_store" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.fn["fub_api_key_store"].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 10000
}

resource "aws_lambda_permission" "apigateway_fub_api_key_store" {
  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["fub_api_key_store"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

resource "aws_apigatewayv2_integration" "fub_oauth_callback" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.fn["fub_oauth_callback"].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 15000 # correct attribute name (NOT timeout_in_millis)
}

resource "aws_apigatewayv2_route" "fub_oauth_callback" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/crm/fub/oauth/redirect"
  target    = "integrations/${aws_apigatewayv2_integration.fub_oauth_callback.id}"
  # No authorization_type → public route (FUB calls it via browser redirect).
}

resource "aws_lambda_permission" "apigw_fub_oauth_callback" {
  statement_id  = "AllowAPIGWInvoke-fub_oauth_callback"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["fub_oauth_callback"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# ── KAN-13: public FUB webhook receiver route ────────────────────────────────
resource "aws_apigatewayv2_integration" "fub_webhook_receiver" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.fn["fub_webhook_receiver"].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 15000
}

resource "aws_apigatewayv2_route" "fub_webhook_receiver" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/webhook/fub/{teamId}"
  target    = "integrations/${aws_apigatewayv2_integration.fub_webhook_receiver.id}"
  # No authorization_type → public route. FUB posts here; the Lambda verifies the
  # FUB-Signature HMAC. teamId comes from the path (per-tenant webhook).
}

resource "aws_lambda_permission" "apigw_fub_webhook_receiver" {
  statement_id  = "AllowAPIGWInvoke-fub_webhook_receiver"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["fub_webhook_receiver"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# ── KAN-17: Google Calendar OAuth (start authorized, callback public) ─────────
resource "aws_apigatewayv2_integration" "cal_google_oauth" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.fn["cal_google_oauth"].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 15000
}

resource "aws_apigatewayv2_route" "cal_google_oauth_start" {
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = "POST /v1/calendar/google/oauth/start"
  target             = "integrations/${aws_apigatewayv2_integration.cal_google_oauth.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

resource "aws_apigatewayv2_route" "cal_google_oauth_callback" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/calendar/google/oauth/callback"
  target    = "integrations/${aws_apigatewayv2_integration.cal_google_oauth.id}"
  # No authorization_type → public route. Google redirects the browser here.
}

resource "aws_lambda_permission" "apigw_cal_google_oauth" {
  statement_id  = "AllowAPIGWInvoke-cal_google_oauth"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["cal_google_oauth"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

resource "aws_apigatewayv2_integration" "session_exchange" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["session_exchange"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "session_exchange" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/session/exchange"
  target    = "integrations/${aws_apigatewayv2_integration.session_exchange.id}"
  # public route (no authorizer) — it IS the login exchange.
}

resource "aws_apigatewayv2_route" "session_logout" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /v1/session/logout"
  target    = "integrations/${aws_apigatewayv2_integration.session_exchange.id}"
  # public — it only clears a cookie + signs out.
}

resource "aws_apigatewayv2_integration" "fub_oauth_init" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["fub_oauth_init"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "fub_oauth_start" {
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = "GET /v1/crm/fub/oauth/start"
  target             = "integrations/${aws_apigatewayv2_integration.fub_oauth_init.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}