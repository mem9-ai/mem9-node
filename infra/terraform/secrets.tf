resource "aws_secretsmanager_secret" "app" {
  name = "${var.name_prefix}-app-secrets"
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id

  lifecycle {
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
