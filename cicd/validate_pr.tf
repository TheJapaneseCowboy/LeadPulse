# ─────────────────────────────────────────────────────────────────────────────
# SUPERSEDED — PR validation moved to GitHub Actions (.github/workflows/validate.yml).
#
# The CodeBuild + CodeConnections webhook approach can't create repo webhooks
# (the AWS Connector GitHub App lacks repo-webhook permission), so validation now
# runs on GitHub's runners — read-only/offline, no AWS connection or webhook.
#
# This file is intentionally empty of resources. The next `terraform apply` in
# cicd/ will DESTROY the now-unused resources created by the earlier version:
#   - aws_codebuild_source_credential.github
#   - aws_iam_role.codebuild_validate (+ its inline policy)
#   - aws_codebuild_project.validate_pr
# That is expected and safe — none of them deploy anything. You can then delete
# this stub file.
# ─────────────────────────────────────────────────────────────────────────────
