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

  # Uncomment after creating the state bucket (see TUTORIAL.md Step 2).
  # backend "s3" {
  #   bucket         = "leadpulse-tfstate-ACCOUNT_ID"
  #   key            = "global/leadpulse/terraform.tfstate"
  #   region         = "us-east-1"
  #   dynamodb_table = "leadpulse-tf-locks"
  #   encrypt        = true
  # }
}
