# Production secret lifecycle

The mem9-node production service owner is responsible for the app secret bundle
in Secrets Manager and its matching GitHub/Terraform inputs. This is an operator
runbook; automatic Secrets Manager rotation is not implemented. Record each
review/rotation in the security task with date, owner, key IDs/version IDs (never
values), deployment run, validation and the next due date. Review the inventory
monthly and after an access change or incident. A document alone is not evidence
that a production rotation has occurred.

## Inventory and schedule

| Value | Routine handling | Suspected exposure |
| --- | --- | --- |
| `QUEUE_CREDENTIAL_KEYRING` | Rotate independent random 32-byte keys at least every 90 days using the overlap procedure below. | Revoke affected key IDs promptly; fail closed for affected reports and ask for resubmission. Assess upstream tenant API key exposure separately. |
| `DATABASE_URL` password | Rotate at least every 90 days in a coordinated database/client change window. Validate new credentials before retiring the old database credential. | Revoke affected database access and coordinate new credentials with all API/worker tasks. |
| `QWEN_API_KEY` | Rotate at least every 90 days using the provider's credential controls; deploy the replacement before revocation when no exposure is suspected. | Revoke at the provider, replace and check for unauthorized usage. |
| `REDIS_PASSWORD` (when enabled) | Rotate at least every 90 days using the Redis supported credential overlap, then require only the new token after all clients move. Keep AUTH/TLS enforced. | Revoke compromised access and coordinate all clients; do not fall back to passwordless Redis. |
| `APP_PEPPER` | Review every 90 days; rotation requires a separately tested fingerprint/data migration. Never blindly replace: this changes tenant-derived identifiers. Track any overdue migration with the security owner. | Contain access, assess affected identifiers and execute a reviewed migration/revocation plan. |
| `GO_INTERNAL_SHARED_SECRET` | New tasks omit this legacy field. Preserve its bundle entry until every rollback target can start without it, then retire the entry and Terraform input. Do not create new consumers. | Replace if exposed while legacy revisions can still require it; otherwise retire after checking rollback dependencies. |

`SENTRY_DSN` is an ingestion identifier, not the Sentry upload credential.
`SENTRY_AUTH_TOKEN` remains an empty compatibility entry; do not reintroduce a
Sentry upload token into runtime secrets. Keep tenant-bypass configuration under
access review even though it is not a credential. Inventory any newly added
bundle field before deployment.

## Queue key rotation without breaking in-flight envelopes

1. Verify the current production keyring without printing it: all key IDs are
   unique, all values decode to independent random 32-byte keys, and none contain
   the published all-zero development example. Terraform validates the entire keyring before publishing the bundle.
   Production startup independently rejects the example under **any** key ID, including decryption-only IDs. This blocklist
   does not prove entropy: generate keys with a cryptographically secure RNG.
2. Generate a new key and unused key ID in a protected session. Update the
   dedicated GitHub `QUEUE_CREDENTIAL_KEYRING` secret and the matching Terraform
   input together; preserve every other bundle field. Use a reviewed targeted
   secret-version plan as described in [the rollout runbook](queue-credential-rollout.md).
   Do not edit only Secrets Manager and leave Terraform/GitHub stale.
3. First deploy a keyring containing old and new keys **with the old ID still
   active**. Wait until every API and worker task has that version. ECS secrets
   are loaded at startup, so writing a secret version alone does not rotate
   running processes. Use the normal release workflow and a fresh task revision
   for each phase; an unchanged release may not restart tasks.
4. Deploy both keys again with the new ID active. During this rollout all
   processes can decrypt both versions. Verify a successful report, credential
   rejection/error rates, queues/DLQs, service health and completed deployments.
5. Only after the last old producer has stopped, wait at least the 600-second
   envelope lifetime plus a clock/rollout margin, and check in-flight work and
   DLQs. Expired envelopes cannot be made valid by keeping a key: arrange
   resubmission instead of replaying them or purging unrelated messages. Remove
   the old ID from all inputs and deploy a third phase. Verify old-ID envelopes
   are rejected. Record completion and the next rotation date.

Before retiring keys, record which task revisions are safe rollback targets.
After revocation, never restore a compromised key or a keyring that cannot read
the currently accepted messages just to make rollback convenient. An application
rollback is separate from a secret rollback, and ECS tasks may still use older
in-memory secrets until replaced.

## Emergency revocation and closure

For a publicly known/compromised queue key, skip the normal overlap that would
continue accepting forged messages: stop affected admissions, replace key IDs,
roll API and workers together, and reject old envelopes. Document affected
reports and resubmission handling. If queue contents may have exposed tenant API
keys, involve the tenant/upstream credential owner for revocation; rotating the
queue key does not revoke those API keys or erase historical queue/log copies.

Do not close the Helix finding on code tests alone. Record production configuration
validation, deployed SHA, service/report checks, the lifecycle review and any
remaining legacy-secret removal or migration work. Track unresolved controls
explicitly rather than asserting that automatic rotation is enabled.
