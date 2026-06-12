# =============================================================================
# variables_auth.tf — NEW variables for the Cognito login work.
# Flat-module safe: variable blocks may live in any .tf file.
# Do NOT redeclare broker_callback_urls here — that one is EDITED in
# variables.tf (see COGNITO_TF_EDITS.md, edit #5).
# =============================================================================

variable "auth_domain" {
  description = "Custom domain for Cognito Managed Login + passkey relying party ID."
  type        = string
  default     = "auth.appointmentturn.com"
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone ID for appointmentturn.com."
  type        = string
  default     = "Z013783230ZQNM4TSV68L"
}

variable "google_client_id" {
  description = "Google OAuth 2.0 client ID. Supply via TF_VAR_google_client_id."
  type        = string
  sensitive   = true
}

variable "google_client_secret" {
  description = "Google OAuth 2.0 client secret. Supply via TF_VAR_google_client_secret."
  type        = string
  sensitive   = true
}
