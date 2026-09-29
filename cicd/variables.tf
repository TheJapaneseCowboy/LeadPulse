# ─────────────────────────────────────────────────────────────────────────────
# cicd/variables.tf — inputs for the AWS-native CI/CD pipeline.
# ─────────────────────────────────────────────────────────────────────────────

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "project" {
  type    = string
  default = "leadpulse"
}

variable "github_owner" {
  description = "GitHub org/user that owns the repo (e.g. narancs)."
  type        = string
}

variable "github_repo" {
  description = "Repository name (e.g. LeadPulse)."
  type        = string
}

variable "github_branch" {
  description = "Branch that drives deploys."
  type        = string
  default     = "main"
}

variable "state_bucket" {
  description = "Existing remote-state bucket (created by leadpulse_infra/state_backend.tf)."
  type        = string
  default     = "leadpulse-tfstate-761103827023"
}

variable "terraform_version" {
  description = "Terraform version CodeBuild installs to run the deploys."
  type        = string
  default     = "1.6.6"
}

variable "infra_dir" {
  description = "Path to the infra module inside the repo."
  type        = string
  default     = "leadpulse_infra"
}

variable "enable_auto_approval" {
  description = "Master switch for gate-driven auto-approval of Approve-Prod. true (default, per Karoly 2026-09-29): the approver resolves the approval when the plan is classified safe AND all gate verdicts are green; ANY doubt (missing/red verdict, escalated plan, error) leaves the approval waiting for a human. Rollback: set false + apply the cicd stack."
  type        = bool
  default     = true
}

variable "smoke_team_id" {
  description = "Permanent dev smoke tenant used by the Gate-Dev E2E journey (bare id, no TEAM# prefix)."
  type        = string
  default     = "TEAM-9c9862b57a224a10b11643ee"
}
