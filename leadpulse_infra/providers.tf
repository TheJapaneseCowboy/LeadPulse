provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "leadpulse"
      Environment = local.is_canonical ? "prod" : var.environment
      ManagedBy   = "terraform"
    }
  }
}

# Billing alarms and budgets must live in us-east-1 regardless of primary region.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = "leadpulse"
      Environment = local.is_canonical ? "prod" : var.environment
      ManagedBy   = "terraform"
    }
  }
}
