locals {
  queue_keyring = try(jsondecode(var.queue_credential_keyring), null)
  queue_keys    = try(local.queue_keyring.encryption_keys, null)
}

resource "aws_secretsmanager_secret" "app" {
  name = "${var.name_prefix}-app-secrets"
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id

  lifecycle {
    # Match parseQueueCredentialKeyring before publishing AWSCURRENT. A canonical
    # 32-byte base64 key has two zero padding bits in its final data character.
    precondition {
      condition = try(
        length(var.queue_credential_keyring) <= 4096 &&
        length(keys(local.queue_keyring)) == 2 &&
        contains(keys(local.queue_keys), local.queue_keyring.encryption_kid) &&
        length(local.queue_keys) <= 8 &&
        length(distinct(values(local.queue_keys))) == length(local.queue_keys) &&
        alltrue([for kid, key in local.queue_keys :
          can(regex("^[A-Za-z0-9_-]{1,64}$", kid)) &&
          can(regex("^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$", key)) &&
          !can(regex("^A{43}=$", key))
        ]), false
      )
      error_message = "Supply a valid queue keyring with an active key ID and up to eight unique, nonzero 32-byte keys in canonical base64."
    }

    precondition {
      condition     = !local.deployment_enabled || var.database_runtime_password != null
      error_message = "Provision and verify a separate DML-only database account before deploying application tasks."
    }
  }

  secret_string = jsonencode(merge({
    DATABASE_URL              = "mysql://${urlencode(var.database_runtime_username)}:${urlencode(var.database_runtime_password == null ? "" : var.database_runtime_password)}@${local.active_database_address}:3306/${var.database_name}"
    APP_PEPPER                = var.app_pepper
    GO_INTERNAL_SHARED_SECRET = var.go_internal_shared_secret
    QUEUE_CREDENTIAL_KEYRING  = var.queue_credential_keyring
    SENTRY_DSN                = var.sentry_dsn
    # Older task revisions still fetch this key at startup. An empty value keeps
    # rollback compatible without retaining the build-only Sentry credential.
    SENTRY_AUTH_TOKEN                             = ""
    QWEN_API_KEY                                  = var.qwen_api_key
    DEEP_ANALYSIS_DAILY_LIMIT_BYPASS_FINGERPRINTS = var.deep_analysis_daily_limit_bypass_fingerprints
  }, var.provision_encrypted_storage ? { REDIS_PASSWORD = var.encrypted_redis_auth_token } : {}))
}

output "app_secret_arn" {
  value = aws_secretsmanager_secret.app.arn
}
