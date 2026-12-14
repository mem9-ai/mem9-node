# Production runtime database account

The API and worker must use a separate MySQL account with only `SELECT`,
`INSERT`, `UPDATE`, and `DELETE` on the application schema. RDS master
credentials remain infrastructure/migration inputs and are never interpolated
into the application `DATABASE_URL`. Active Terraform deployments reject missing
runtime credentials or reuse of the master username/password.

## Provision and verify before cutover

1. Generate a distinct account name and a random base64url password of at least
   32 characters. Keep credentials in Secrets Manager / protected GitHub secrets,
   never in task overrides, logs or release artifacts.
2. Run `scripts/provision-runtime-db.cjs` in a one-off task on the production
   private network, with administrative `DATABASE_URL`, candidate
   `RUNTIME_DATABASE_URL`, and the existing `DATABASE_TLS_CA_FILE`. Both URLs
   must target the same host/schema. Inject both through ECS secret references.
3. The script creates the account with `REQUIRE SSL`, grants only the four DML
   privileges, then authenticates as that account and verifies its exact grants
   and application-table readability without reading customer rows. An existing account is verified without
   resetting its password or extending its privileges. Failure stops the cutover.
4. Store a JSON object containing only `database_runtime_username` and
   `database_runtime_password` in GitHub secret `RUNTIME_DATABASE_TF_VARS`.
   Retain this secret for every later release.

## Release

Use the production workflow with TLS `enforced` and
`runtime_database_cutover=true` for the first cutover. This permits only the
application secret **version replacement** in addition to the usual API/worker
task definitions and services; it does not permit database, IAM, networking or
other secret changes. Inspect that plan before release. Ordinary releases keep
the option false. Updating the shared secret before rolling tasks is compatible
with the previous application version, whose DML-only behavior is tested in CI.

Verify both services reach a single completed deployment and every old task
has exited. Run `CURRENT_USER()` and `SHOW GRANTS` in a one-off task using the
new production definition, then check health, application reads, logs and queues.
Do not run Prisma migrations or schema DDL under the runtime account.

Application rollback retains the new runtime credential: old supported images
also work with the DML-only account, and their task definitions read the current
secret version. A database-credential rollback is a separate operation; do not
restore the old broad credential as an incidental part of an image rollback.

## Local / CI verification

CI runs the same provisioning script twice against the isolated
`mem9_security_test` database, then exercises the real concurrency, lifecycle,
pagination and quota operations with the newly provisioned DML-only account.
Only this local test database may omit TLS. Terraform mock tests cover credential
separation and rejection of missing or reused credentials.
