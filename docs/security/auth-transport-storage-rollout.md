# Authentication, transport, and storage remediation

## Current production storage verification (2026-12-14, Asia/Shanghai)

Live checks of account `401696231252`, region `ap-southeast-1`, confirmed:

- Production API task revision 38 connects to `mem9-node-prod-mysql-encrypted`,
  which has `StorageEncrypted=true` and is not publicly accessible.
- Both production task definitions configure the encrypted Redis endpoint
  `mem9nodeprodredisenc` and inject `REDIS_PASSWORD` from Secrets Manager. The
  replication group has at-rest encryption, transit encryption and AUTH enabled.
  A task using the production network and credentials received `PONG` with AUTH
  and `NOAUTH Authentication required` without credentials.
- The old unencrypted production instances and suspended staging instances
  still exist. The active endpoint verification does not establish that retained
  copies or historical snapshots have been removed or encrypted.
- The database runtime still used the RDS master account at verification time;
  that separate finding requires the runtime-account cutover described in
  [runtime-database-account.md](runtime-database-account.md).

Finding `46f13432-9530-4fc0-94b8-ebe0f1e87242` treats the default Terraform flags
as the live configuration. The deployed endpoints contradict that assumption;
assess retained legacy storage separately. Do not redo the data migration based
only on the default flags or the historical observations below.

## Historical pre-remediation state (2026-11-24, Asia/Shanghai)

The following observations describe the old deployment, not current production.

Branch base: `origin/main` at `15b3b845dbbdeef7f665a9627965f058c59f62fe`.
AWS account `401696231252`, region `ap-southeast-1` was checked read-only.

| Finding | Verified behavior | Change / remaining gate |
| --- | --- | --- |
| `bf996712-a454-4b48-94c1-c46a4fb95064`: authentication | Source supports `noop` and trusts a cached `active` verdict for 300 seconds. Both deployed task definitions use `remote`; production does not currently run `noop`. | Remove `noop` in every environment and stop caching successful verification. Deploy and test revocation before requesting rescan. |
| `dff90ea3-cad7-4002-9235-a0e8f698de19`: staging HTTP | Staging retains an HTTP forwarding listener and HTTP upstream configuration, but both ECS services are already at 0 desired/running tasks and the ALB security group has **no ingress rules**. `deploy-staging.yml` is `disabled_manually`, with no running deployment. | Keep staging suspended, retaining data. Future enablement requires HTTPS prerequisites. No live resource mutation was needed to suspend it. |
| `1a952adf-7998-4e6e-b552-23893417af00`: storage | Both RDS instances have `StorageEncrypted=false`. Both Redis groups have `AtRestEncryptionEnabled=false`, `AuthTokenEnabled=false`, and TLS `required`. | Restore separate encrypted resources, validate, then cut over under a write freeze. Existing storage is retained. |
| Same compound storage finding: S3 | Both payload buckets already report default `AES256` encryption and all four public-access-block settings enabled. Neither has a bucket policy. Default encryption is not proof that every historical object was encrypted. | Manage encryption/public-access controls explicitly and add a deny for non-TLS requests. Inspect existing object encryption before claiming historical coverage. |

Production API/worker were at 6/6 and 2/2 tasks with image `15b3b84...`.
Production source and verifier URLs use HTTPS. Staging source/verifier URLs point
to an HTTP-only ALB and must not be carried into a future enabled deployment.
No claim of live exploitation, production remediation, or scanner closure is made.

The Go server's inspected `/v1alpha2/status` handler authenticates the supplied
`X-API-Key` against its control-plane state. It does not define a shared-secret
header. This patch therefore does not invent a header or claim mutual service
authentication. New task definitions omit `GO_INTERNAL_SHARED_SECRET`. Older task
revisions still need its bundle entry at startup. Keep that entry until those
rollback targets have retired.

## Application rollout

The global Nest guard authenticates each controller request before charging
its tenant quota. Only the two health probe handlers opt out. A fresh ACTIVE
response from the upstream service authorizes local subject creation. A pending
or disabled local subject remains blocked. During rollout, check both probes,
a protected route without credentials, and a valid request charged exactly once.

1. Existing `.env` files with `GO_VERIFY_MODE=noop` must change to `remote` and
   point at a real verifier. Tests inject mocks rather than bypass authentication.
2. Every successful authenticated request now calls the verifier. Old Redis
   `active` values are ignored immediately; no cache flush or key rotation is
   needed. Local disabled subjects and negative cache entries still deny access.
   Upstream failures return 503 even when an old positive cache entry exists.
3. Measure verifier latency, availability, and request volume during deployment.
   Removal of positive caching increases verifier calls. The existing pre-auth
   admission limits remain enabled; there is no new retry loop or stale-success
   fallback. Negative caches can delay reactivation for up to 60 seconds.
4. Check a valid key, revoke it in an authorized test tenant, and verify the next
   request fails. Test invalid keys and a verifier outage. Do not revoke a real
   customer key for a smoke test.
5. All external source/verifier/LLM URLs require HTTPS, including outside
   production. Only development/test loopback HTTP endpoints are allowed. An
   explicit `UPSTREAM_HTTPS_REQUIRED=false` cannot bypass the restriction.

## Keep staging suspended

`staging_enabled` defaults to false. In staging this forces API and worker task
counts to zero and omits the HTTPS listener and ingress rule, even if old variables
request nonzero task counts. The HTTP listener and port-80 rule are removed from
Terraform. RDS, Redis, S3, queues, and other data are retained; retained resources
continue to incur costs. This is suspension, not environment deletion.

The GitHub deployment job additionally requires repository variable
`STAGING_ENABLED=true`. Its current workflow is also manually disabled on GitHub.
Do not re-enable either gate until all of these are ready:

- A dedicated DNS hostname pointing to the staging ALB, and an issued certificate
  covering it in `ap-southeast-1`. The currently issued production certificate
  covers only `napi.mem9.ai`; this account has no `mem9.ai` Route53 hosted zone.
- HTTPS source and verifier endpoints, plus current runtime secrets/keyring.
- Verified encrypted database and Redis restores with both storage flags enabled,
  Redis AUTH, S3 transport controls and encryption on all queues and DLQs.
- Explicitly reviewed `staging_enabled=true`, `api_domain_name`, and
  `api_certificate_arn` variables. The health check uses the certificate-covered
  HTTPS hostname, never a raw ALB DNS name and never `curl -k`.

The production deployment workflow retains its currently verified hostname and
certificate ARN. It never inherits staging's suspension flag.

## Infrastructure preparation

The ordinary production release guard intentionally rejects data-resource and
Secrets Manager changes. Do not widen it to allow this migration. Use a separate,
reviewed infrastructure plan against the existing environment state before the
normal application release. Keep state/plan artifacts private because they
contain secrets. Never initialize an empty state for an existing environment.

Production and enabled staging require both `provision_encrypted_storage`
and `use_encrypted_storage`. Keep the protected snapshot identifiers and Redis
token aligned with the existing encrypted resources. A release that would
change storage, downgrade encryption, or replace a queue requires investigation
before proceeding. Verify managed encryption on both queues and both DLQs.

Suspended staging can prepare encrypted copies with the cutover flag off.
It must stay suspended until both endpoints are validated and switched.
Account for original stores and snapshots separately under the retention policy.

## Data-preserving migration window

The pre-cutover steps below apply to suspended staging only.
Keep both flags enabled throughout production maintenance.

Keep migration inputs in the repository Actions secret
`STORAGE_PROTECTION_TF_VARS` as a JSON object. The production workflow writes it
after the existing production variables without replacing `TF_VARS`. Allowed
keys are `provision_encrypted_storage`, `use_encrypted_storage`,
`encrypted_database_snapshot_identifier`, `redis_migration_snapshot_name`,
`encrypted_redis_auth_token`, `maintenance_mode`, `api_desired_count`, and
`worker_desired_count`. Keep the secret aligned with each applied infrastructure
phase, and prevent concurrent application releases during the migration.

`maintenance_mode=true` installs a priority-1 catch-all HTTPS 503 rule at the ALB
without forwarding new requests. The default forward action remains associated
with the target group so ECS can update stopped services during maintenance.
It does not stop existing work; set task counts to zero only after
draining and checking active jobs. Retain HTTPS, network isolation and original
stores. After validation, restore the recorded task counts while ingress is
still closed, verify private readiness, then set `maintenance_mode=false`.
Review and apply these infrastructure plans separately: the normal application
workflow deliberately rejects listener/storage/secret changes, and its public
readiness probe cannot pass while maintenance is enabled.

After cutover, keep provisioning and use flags true, both final snapshot names
and the Redis token in the protected secret. Keep maintenance false and the
normal desired counts. A future release must not fall back to old endpoints or
try to remove the encrypted resources. Before a migration, reconstruct/check
the full production baseline against remote state and require a no-change plan;
never trust defaults or an old local variables file for a production apply.

RDS cannot turn on encryption in place; use an encrypted snapshot copy and
restore. Redis at-rest encryption likewise needs a new replication group. These
constraints are documented by [RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.Encryption.html)
and [ElastiCache](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/at-rest-encryption.html).

1. Agree the maintenance window and allowed downtime. Record original endpoints,
   desired counts, task revisions, secret version, database version, encryption
   key, and the exact existing state. Rehearse separately before the final window.
   Do not use a stale rehearsal snapshot for the final cutover.
2. Stop new API admissions at the ingress boundary. Drain active requests/jobs;
   inspect both main queues, both DLQs, in-flight SQS messages, scheduled writers,
   database connections, and leases. Do not purge queues. Stop API/worker tasks
   only after agreed drain/cancellation handling; prove no process can write to
   either store. Keep ingress closed through validation.
3. Take final RDS and Redis snapshots during that same write freeze. Copy the RDS
   snapshot with encryption enabled and the chosen KMS key; wait until all final
   snapshots/copies are available. Retain originals. Capture database row counts,
   key tenant/report invariants, Redis key counts and TTL expectations, and queue
   state for validation. Redis TTLs may naturally expire during the window.
4. Supply protected variables:

   ```hcl
   provision_encrypted_storage            = true
   use_encrypted_storage                  = false
   encrypted_database_snapshot_identifier = "<final-encrypted-copy>"
   redis_migration_snapshot_name          = "<final-redis-snapshot>"
   # encrypted_redis_auth_token comes from a protected variable, never a commit.
   ```

   Create `mysql_encrypted[0]` and `redis_encrypted[0]` alongside the originals.
   The RDS snapshot must be encrypted MySQL 8.4. Redis enables at-rest encryption,
   required TLS, and required AUTH (`SET`, not optional `ROTATE`). The password is
   stored in Secrets Manager, not in task environment values or connection URLs.
   Its key is retained while provisioning remains enabled, including rollback.
   Review the plan: **no deletion or replacement of either original store**.
5. Validate the restored database/schema, encrypted snapshots/backups, private
   access and TLS. Compare the captured tenant/report invariants and Redis data.
   Prove passwordless/wrong-password Redis commands fail and TLS+AUTH succeeds.
   Ensure the database user/password in the existing secret matches the restored
   snapshot. Reconcile any earlier writes before proceeding.
6. With writes still frozen, plan `use_encrypted_storage=true`. This changes the
   database secret endpoint, Redis endpoint and ECS password injection together.
   Apply the reviewed configuration with services stopped; then register/start
   the new application task revisions and verify private readiness and authorized
   business smoke tests. Only then reopen ingress and resume normal desired counts.
7. Confirm one completed ECS deployment per service, healthy targets, normal
   queues/DLQs, no authentication/TLS errors, and expected business results. Preserve
   both originals and snapshots until the retention and rollback decision is
   explicitly approved. Never set `provision_encrypted_storage=false` after creation;
   `prevent_destroy` intentionally blocks removal.

## Rollback boundary

If validation fails before staging accepts writes, keep it suspended and
preserve both copies while resolving the failure. After any new write to an
encrypted store, the original copy is stale. Freeze writes and reconcile data
or fix forward. Keep production on encrypted endpoints even when rolling back
an application revision. Verify that the selected revision uses the current
endpoints and compatible credentials before starting it.

## Validation and closure

Local checks cover authentication/revocation, HTTPS restrictions, typechecking,
builds, and mocked Terraform plans for restore, cutover, invalid inputs,
unencrypted snapshot rejection, and suspended staging. Mock tests never contact
AWS and do not prove restore/data integrity or a zero-downtime migration.

Helix changes require separate review of exact wording. Request rescans only for
the scope actually deployed/validated; do not close the compound storage finding
from application tests, default S3 encryption, or an undeployed migration plan.
