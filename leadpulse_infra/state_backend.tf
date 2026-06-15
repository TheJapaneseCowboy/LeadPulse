# ─────────────────────────────────────────────────────────────────────────────
# state_backend.tf — intentionally empty.
#
# The Terraform state bucket (leadpulse-tfstate-<account>) is a BOOTSTRAP
# resource: it must exist before `terraform init`, so it is NOT managed by the
# config that uses it as a backend (managing it here caused recurring
# "BucketAlreadyExists" on every apply). It already exists and is referenced
# only by backend-*.s3.tfbackend.
#
# State LOCKING is now S3-native (use_lockfile = true in the backend configs) —
# no DynamoDB lock table is required, so aws_dynamodb_table.tf_locks is gone too.
#
# If you ever need to recreate the state bucket from scratch:
#   aws s3api create-bucket --bucket leadpulse-tfstate-<acct> --region us-east-1
#   aws s3api put-bucket-versioning --bucket leadpulse-tfstate-<acct> \
#       --versioning-configuration Status=Enabled
# ─────────────────────────────────────────────────────────────────────────────
