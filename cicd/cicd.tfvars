# Fill in your GitHub repo. The pipeline deploys on push to github_branch.
# Repo resolves to <github_owner>/<github_repo> (here: TheJapaneseCowboy/LeadPulse).
github_owner  = "TheJapaneseCowboy"
github_repo   = "LeadPulse"
github_branch = "main"

aws_region   = "us-east-1"
state_bucket = "leadpulse-tfstate-761103827023"

# Must be >= 1.10 — the backend uses `use_lockfile` (S3-native locking),
# which 1.6.6 rejects. Set this to match your local `terraform version`.
terraform_version = "1.10.5"
