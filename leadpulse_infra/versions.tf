terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }

  # ── Remote state (per-environment) ───────────────────────────────────────
  # PARTIAL backend: the per-env settings (state key) come from a -backend-config
  # file so prod and staging keep SEPARATE state in the SAME bucket:
  #     prod    → terraform init -backend-config=backend-prod.s3.tfbackend
  #     staging → terraform init -backend-config=backend-staging.s3.tfbackend
  #
  # BOOTSTRAP (one time, see MULTI_ENV_GUIDE.md): the state bucket + lock table
  # are created by state_backend.tf. On first use, keep this block COMMENTED,
  # `terraform apply` prod with local state to create them, THEN uncomment and run
  # `terraform init -backend-config=backend-prod.s3.tfbackend -migrate-state`.
  # Migrating only moves state LOCATION — prod resources are unchanged.
  backend "s3" {}
}
