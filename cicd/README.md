# CI/CD — AWS-native promotion pipeline (CodePipeline + CodeBuild)

GitHub push → **Validate** → **Apply dev** → **manual approval** → **Plan + Apply
prod**. No GitHub Actions, no local `terraform` for routine changes. This folder
is its own Terraform with its own state (`cicd/terraform.tfstate`) so the pipeline
never manages itself.

```
Source(GitHub) → Validate → Deploy-Dev → Plan-Prod → Approve-Prod → Apply-Prod
                 fmt/validate  apply dev   plan prod    (human)       apply prod
```

## One-time bootstrap

```bash
cd cicd
# 1) edit cicd.tfvars (github_owner / github_repo / branch)
terraform init -backend-config=backend.s3.tfbackend
terraform apply -var-file=cicd.tfvars
```

After apply:

1. **Authorize GitHub.** The connection starts `PENDING`. In the AWS console →
   Developer Tools → Settings → Connections → `leadpulse-cicd-github` → **Update
   pending connection** → install/authorize on your repo. (One click; can't be
   done from the CLI.)
2. **Fill the CI secret** with the values the deploys need:
   ```bash
   aws secretsmanager put-secret-value --secret-id leadpulse/cicd/secrets \
     --secret-string '{"google_client_id":"...","google_client_secret":"...","site_basic_auth_password":"..."}'
   ```
3. Push to `main` (or run the pipeline manually in the console). It validates,
   applies **dev**, then waits at **Approve-Prod**. Review the **Plan-Prod**
   CodeBuild logs, approve, and it applies **prod**.

## How it maps to the two environments

The pipeline runs the SAME `leadpulse_infra` module twice — only the
`-backend-config` and `-var-file` differ:

| Stage | Backend | Var file |
|---|---|---|
| Deploy-Dev | `backend-dev.s3.tfbackend` | `dev.tfvars` |
| Plan/Apply-Prod | `backend-prod.s3.tfbackend` | `prod.tfvars` |

`TF_VAR_google_client_id`, `TF_VAR_google_client_secret`, and
`TF_VAR_site_basic_auth_password` are injected into the deploy/plan/apply builds
from Secrets Manager (`leadpulse/cicd/secrets`), so they never live in the repo.

## Notes / hardening

- The CodeBuild deploy role has **AdministratorAccess** because `terraform apply`
  touches Lambda/IAM/Cognito/DynamoDB/CloudFront/ACM/Route53/KMS/Secrets/SQS. Lock
  it down later with a permission boundary, or (stronger) move dev/prod to
  separate accounts under an Org and gate with SCPs (see the multi-account note).
- Prod apply **re-plans and applies** in one container after the approval (the
  reviewed plan is in the Plan-Prod logs). This is robust for a module that builds
  Lambda zips at apply time; the manual approval is the gate.
- To deploy only on a release rather than every push to `main`, point
  `github_branch` at a `release/*` branch or switch the source to a tag trigger.
