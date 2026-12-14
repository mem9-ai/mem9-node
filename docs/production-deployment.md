# Production deployment

Production is released manually from the current `main` commit. Image builds,
Terraform plan/apply, and ECS deployment happen in one workflow run, so there
is no separately selected image SHA or saved intermediate Terraform plan.

## Workflows

### Pull-request checks

`.github/workflows/ci.yml` runs for pull requests targeting `main`:

1. Install dependencies from the lockfile.
2. Run `pnpm verify` (typecheck, unit tests, and application build).
3. Check Terraform formatting.
4. Initialize Terraform without a backend and validate the configuration.

The repository does not currently define a benchmark command. Add it to this
workflow after the project has a stable benchmark script and failure threshold.

### Admission and runtime security rollout

Before releasing the admission/lifecycle changes:

1. Deploy the dashboard pagination companion change first. It is compatible with
   the previous backend. `GET /v1/memory-analysis/report/list` now defaults to 20
   results and accepts `limit` (1–100) and `offset` (0–100000), retaining the array
   response and full report content. Other consumers must paginate as well.
2. Verify all existing Prisma migrations are applied, including the memory report
   table and asynchronous-status migration. The application no longer creates or
   alters tables at runtime; run migrations with a separate migration principal.
3. Require the CI Runtime security job to pass. It tests real concurrent MySQL
   admissions with a DML-only principal and verifies both images run as non-root.
4. Release API and worker together, then verify health, queue/DLQ depth, report
   history, quota rejection, and upload retries. Retain the previous task-definition
   pair for rollback. Do not revoke runtime database grants in this application
   release; credential/grant rotation requires its own verification and rollback.

Batch uploads use conditional S3 creation so a competing request cannot overwrite
an accepted payload. Identical retries remain supported; different payloads at the
same batch key are rejected. Terminal jobs cannot be reopened, and duplicate
worker outcomes cannot increment database counters twice. Failed deliveries remain
eligible for SQS dead-letter redrive.

### Production release

Run `.github/workflows/deploy-production.yml` from the `main` branch in GitHub
Actions, retaining the enforced data-TLS setting. Every release requires the
protected `RUNTIME_DATABASE_TF_VARS` secret. The one-time
`runtime_database_cutover` option permits the verified runtime credential switch;
see [the database account runbook](security/runtime-database-account.md).
The workflow:

1. Locks the run to the `main` commit identified by `github.sha`.
2. Assumes the image role through GitHub OIDC.
3. Builds and pushes API and worker images tagged with that full SHA. A rerun
   reuses an existing immutable image and builds only a missing image.
4. Reads both ECR image digests.
5. Assumes the deployment role through GitHub OIDC.
6. Reads the currently deployed API and worker task definitions for rollback.
7. Initializes the KMS-encrypted S3 Terraform backend.
8. Creates a local `tfplan` in the same runner.
9. Rejects changes outside the API/worker ECS task definitions and services,
   service deletion/replacement, and task-definition deletion without replacement.
   An explicitly requested runtime database cutover also permits replacement of
   the application secret version after the new account has been verified.
   The guard logs only changed resource addresses and actions.
10. Uploads a temporary restore point containing the task-definition pair that
   is currently online, then immediately applies the plan.
11. Waits for both ECS services to become stable.
12. Uploads a release record containing the SHA, image pair, task-definition
    pair, and previous task-definition pair.
13. Deletes the temporary restore point after the successful release record is
    safely uploaded. Failed runs keep their restore point for recovery.

Terraform owns the ECS task definitions and the ECS services' task-definition
references. Normal deployment must not call `aws ecs update-service` directly.
Infrastructure changes or drift outside those four ECS resources require a
separately reviewed infrastructure rollout; the production release stops before
recording a restore point or applying such a plan.

The workflow does not use a GitHub Environment. The **Run workflow** action is
the production release decision. The job-level branch check and both AWS role
trust policies must restrict production access to `refs/heads/main`.

### Production rollback

`.github/workflows/rollback-production.yml` also has no inputs. It finds the
release record matching the task-definition pair currently used by ECS and
switches both services to the previous pair recorded by that release.

If the current deployment failed before it could write a success record, the
workflow falls back to the newest recorded successful task-definition pair. If
there has never been a successful CI release, it uses the newest failed run's
pre-deployment restore point. It refuses to continue if it cannot find a usable
record or if either target task definition is inactive.

Rollback changes the ECS service references directly and intentionally leaves
Terraform state untouched. The next production release refreshes the state and
deploys its new task-definition pair. API and worker updates are coordinated by
one workflow but are not an atomic AWS transaction.

## Terraform state

Terraform state and its lock file use the existing S3 backend:

```text
s3://mem9-node-prod-terraform-state/mem9-node/production/terraform.tfstate
s3://mem9-node-prod-terraform-state/mem9-node/production/terraform.tfstate.tflock
```

The bucket must keep:

- versioning;
- default SSE-KMS encryption;
- Block Public Access;
- an HTTPS-only bucket policy;
- state and lock-file permissions scoped to the two objects above.

The bucket no longer stores `tfplan` or release-candidate files. Existing
`mem9-node/production/plans/` lifecycle rules and IAM permissions are harmless
but can be removed after the new workflow has been verified.

### Migrate an existing local state

Run this once from the machine holding the real production
`terraform.tfstate`. Never run production Terraform against a new empty state.

```bash
terraform -chdir=infra/terraform init -migrate-state \
  -backend-config="bucket=mem9-node-prod-terraform-state" \
  -backend-config="key=mem9-node/production/terraform.tfstate" \
  -backend-config="region=ap-southeast-1" \
  -backend-config="encrypt=true" \
  -backend-config="kms_key_id=<TF_STATE_KMS_KEY_ARN>" \
  -backend-config="use_lockfile=true"
```

Confirm the remote state before removing the local backup.

## GitHub configuration

Create one repository-level GitHub Actions secret named `TF_VARS`. Its value is
the complete production `terraform.tfvars` content. The workflow writes it to
the ephemeral runner without printing it and removes the runner after the job.

Store the production queue encryption keyring JSON in a separate repository
secret named `QUEUE_CREDENTIAL_KEYRING`. The release workflow requires it and
writes `queue-credential.auto.tfvars.json`, preserving the existing `TF_VARS`.
Apply the matching app-secret version before releasing the encryption code;
see [queue credential rollout](security/queue-credential-rollout.md).

Neither `TF_VARS` nor `STAGING_TF_VARS` may contain `sentry_auth_token`. Keep
`sentry_dsn` for runtime error reporting. Sentry authentication tokens belong
only in the sourcemap upload process, outside Terraform and ECS. Existing
environments need the separate [Sentry token cleanup](security/sentry-token-rollout.md)
before their next application deployment; the normal release scope guard
intentionally rejects changes to Secrets Manager versions.

Do not add these release-specific values to `TF_VARS`:

```text
release_id
api_image
worker_image
```

The workflow supplies those three values from the release SHA and its two ECR
images. Command-line `-var` values take precedence if an older local file still
contains them, but removing them from `TF_VARS` keeps ownership unambiguous.

Protect `main` and require the `Verify` status check before merge. Block force
pushes and branch deletion. A benchmark is not a required check until a real
benchmark command exists in the repository.

## AWS OIDC roles

Keep the two existing roles but restrict both trust policies to this repository
and the `main` branch subject:

```text
repo:mem9-ai/mem9-node:ref:refs/heads/main
```

- `mem9-node-prod-github-prepare`: ECR login, image lookup, and image push for
  the API and worker repositories only.
- `mem9-node-prod-github-apply`: Terraform state/KMS access, infrastructure
  plan/apply permissions, ECS read/update permissions, and task-definition
  retention permissions.

Terraform's S3 bucket refresh also requires these two read-only actions on the
application payload bucket:

```text
s3:GetAccelerateConfiguration
s3:GetReplicationConfiguration
```

Both role trust policies currently use the `main` branch subject shown above.
The unused GitHub `production` Environment may remain or be deleted.

## Retention

- ECR images use immutable full-SHA tags.
- ECS keeps the latest 30 active API revisions and 30 active worker revisions.
- GitHub keeps the latest 30 successful release-record artifacts, subject to
  the repository's artifact retention limit.
- A failed deployment keeps its temporary pre-deployment restore point. A
  successful deployment deletes that temporary record after uploading the
  permanent release record.
- Rollback records are stored separately and do not participate in selecting a
  rollback target.

Do not introduce a count-based ECR lifecycle rule until it can preserve every
image referenced by the retained release records.

## Database migrations

These workflows do not run database migrations. Schema changes require a
separately reviewed, backward-compatible migration process.
