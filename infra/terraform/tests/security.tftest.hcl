# All provider operations are mocked: these tests never create cloud resources.
mock_provider "aws" {
  override_during = plan
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_subnet" {
    defaults = { cidr_block = "10.0.1.0/24" }
  }
  mock_data "aws_db_snapshot" {
    defaults = {
      encrypted       = true
      engine_version  = "8.4.9"
      db_snapshot_arn = "arn:aws:rds:ap-southeast-1:123456789012:snapshot:encrypted-final"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/test" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/test/1234567890123456" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:targetgroup/test/1234567890123456" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:listener/app/test/1234567890123456/1234567890123456" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::test-payloads" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { url = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/test" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:test-123456" }
  }
  mock_resource "aws_db_instance" {
    defaults = { address = "original.db.example" }
  }
  mock_resource "aws_elasticache_replication_group" {
    defaults = { primary_endpoint_address = "original.cache.example" }
  }
  override_resource {
    target = aws_db_instance.mysql_encrypted[0]
    values = { address = "encrypted.db.example" }
  }
  override_resource {
    target = aws_elasticache_replication_group.redis_encrypted[0]
    values = { primary_endpoint_address = "encrypted.cache.example" }
  }
  # Inspect the configured container JSON before the real provider's apply-time
  # normalization. Other resources/data still use the mock provider's schema.
  override_resource {
    target = aws_ecs_task_definition.api
  }
  override_resource {
    target = aws_ecs_task_definition.worker
  }
}

variables {
  aws_region                = "ap-southeast-1"
  name_prefix               = "mem9-test"
  environment_name          = "staging"
  staging_enabled           = true
  release_id                = "0123456789abcdef0123456789abcdef01234567"
  api_image                 = "test-api:0123456789abcdef0123456789abcdef01234567"
  worker_image              = "test-worker:0123456789abcdef0123456789abcdef01234567"
  api_certificate_arn       = "arn:aws:acm:ap-southeast-1:123456789012:certificate/test"
  api_domain_name           = "staging.example.com"
  vpc_id                    = "vpc-12345678"
  public_subnet_ids         = ["subnet-12345678", "subnet-87654321"]
  private_subnet_ids        = ["subnet-12345678"]
  database_subnet_ids       = ["subnet-12345678", "subnet-87654321"]
  database_password         = "test-db-password"
  database_runtime_password = "test-runtime-password-1234567890123456"
  app_pepper                = "test-pepper-1234567890123456"
  go_internal_shared_secret = "test-shared-secret"
  queue_credential_keyring = jsonencode({
    encryption_kid  = "current"
    encryption_keys = { current = base64encode("0123456789abcdef0123456789abcdef") }
  })
  provision_encrypted_storage            = true
  use_encrypted_storage                  = true
  encrypted_database_snapshot_identifier = "encrypted-final"
  redis_migration_snapshot_name          = "redis-final"
  encrypted_redis_auth_token             = "test-redis-auth-token-123"
  sentry_dsn                             = ""
  mem9_source_api_base_url               = "https://upstream.example.com/v1alpha2/mem9s"
  qwen_model                             = "test-model"
  qwen_api_key                           = "test-api-key"
}

run "active_staging_enforces_https_and_queue_encryption" {
  command = plan
  assert {
    condition     = length(aws_lb_listener_rule.maintenance) == 0
    error_message = "Normal operation must not install a maintenance catch-all rule."
  }
  assert {
    condition = alltrue([for queue in [
      aws_sqs_queue.analysis_batch, aws_sqs_queue.analysis_batch_dlq,
      aws_sqs_queue.analysis_llm, aws_sqs_queue.analysis_llm_dlq
    ] : queue.sqs_managed_sse_enabled])
    error_message = "Every analysis queue and dead-letter queue must use managed encryption."
  }
  assert {
    condition     = length(aws_lb_listener.https) == 1 && aws_lb_listener.https[0].port == 443 && aws_lb_listener.https[0].protocol == "HTTPS" && aws_lb_listener.https[0].default_action[0].type == "forward" && length(aws_lb_listener.https[0].default_action[0].fixed_response) == 0 && output.api_health_url == "https://staging.example.com/health/ready"
    error_message = "Staging must expose HTTPS with a certificate-covered health hostname."
  }
  assert {
    condition     = jsondecode(aws_s3_bucket_policy.analysis_payloads.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false" && jsondecode(aws_s3_bucket_policy.analysis_payloads.policy).Statement[0].Effect == "Deny"
    error_message = "Payload transport must reject HTTP."
  }
}

run "reject_legacy_storage_in_production" {
  command = plan
  variables {
    environment_name      = "prod"
    use_encrypted_storage = false
  }
  expect_failures = [var.use_encrypted_storage]
}

run "reject_reactivation_on_legacy_storage" {
  command = plan
  variables { use_encrypted_storage = false }
  expect_failures = [var.use_encrypted_storage]
}

run "reject_zero_active_key" {
  command = plan
  variables {
    environment_name = "prod"
    queue_credential_keyring = jsonencode({
      encryption_kid  = "renamed"
      encryption_keys = { renamed = base64encode(join("", [for i in range(32) : "\u0000"])) }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_zero_retired_key" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid = "current"
      encryption_keys = {
        current = base64encode("0123456789abcdef0123456789abcdef")
        old     = base64encode(join("", [for i in range(32) : "\u0000"]))
      }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_malformed_keyring" {
  command = plan
  variables { queue_credential_keyring = "invalid" }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_invalid_retired_id" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "current"
      encryption_keys = { current = base64sha256("current"), "bad id" = base64sha256("old") }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_duplicate_key_material" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "current"
      encryption_keys = { current = base64sha256("same"), old = base64sha256("same") }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_noncanonical_base64" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "current"
      encryption_keys = { current = format("%sB=", substr(base64sha256("current"), 0, 42)) }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_too_many_keys" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "0"
      encryption_keys = { for i in range(9) : tostring(i) => base64sha256(tostring(i)) }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_missing_active_id" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "current"
      encryption_keys = { old = base64sha256("old") }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_numeric_active_id" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = 1
      encryption_keys = { "1" = base64sha256("first") }
    })
  }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "allow_key_rotation_overlap" {
  command = plan
  variables {
    queue_credential_keyring = jsonencode({
      encryption_kid  = "current"
      encryption_keys = { current = base64sha256("current"), old = base64sha256("old") }
    })
  }
}

run "runtime_credentials_are_separate" {
  command = plan
  assert {
    condition     = startswith(nonsensitive(jsondecode(aws_secretsmanager_secret_version.app.secret_string).DATABASE_URL), "mysql://mem9_runtime:") && !strcontains(nonsensitive(aws_secretsmanager_secret_version.app.secret_string), var.database_password)
    error_message = "The application secret must not contain the master database credentials."
  }
}

run "runtime_tasks_only_receive_required_auth_secrets" {
  command = plan
  assert {
    condition = alltrue([for task in [aws_ecs_task_definition.api, aws_ecs_task_definition.worker] : (
      !contains([for secret in jsondecode(task.container_definitions)[0].secrets : secret.name], "GO_INTERNAL_SHARED_SECRET") &&
      contains([for secret in jsondecode(task.container_definitions)[0].secrets : secret.name], "QUEUE_CREDENTIAL_KEYRING")
    )])
    error_message = "Both services require the queue keyring and must omit the legacy shared secret."
  }
}

run "reject_master_as_runtime" {
  command = plan
  variables { database_runtime_username = "mem9" }
  expect_failures = [var.database_runtime_username]
}

run "reject_active_deployment_without_runtime_password" {
  command = plan
  variables { database_runtime_password = null }
  expect_failures = [aws_secretsmanager_secret_version.app]
}

run "reject_reused_master_password" {
  command = plan
  variables {
    database_password         = "shared-password-12345678901234567890"
    database_runtime_password = "shared-password-12345678901234567890"
  }
  expect_failures = [var.database_runtime_password]
}

run "maintenance_blocks_ingress_without_stopping_drain" {
  command = plan
  variables {
    environment_name = "prod"
    maintenance_mode = true
  }
  assert {
    condition     = aws_lb_listener.https[0].default_action[0].type == "forward" && length(aws_lb_listener.https[0].default_action[0].forward) == 1 && aws_lb_listener_rule.maintenance[0].priority == 1 && aws_lb_listener_rule.maintenance[0].action[0].fixed_response[0].status_code == "503" && one(aws_lb_listener_rule.maintenance[0].condition).path_pattern[0].values == toset(["/*"])
    error_message = "Maintenance must block every path with a priority-1 503 rule while preserving the default target association required by ECS."
  }
  assert {
    condition     = aws_ecs_service.api.desired_count == 6 && aws_ecs_service.worker.desired_count == 2
    error_message = "Entering maintenance must let existing tasks drain before an explicit stop."
  }
}

run "restore_without_cutover" {
  command = plan
  variables {
    staging_enabled       = false
    use_encrypted_storage = false
  }
  assert {
    condition     = aws_db_instance.mysql_encrypted[0].storage_encrypted && aws_elasticache_replication_group.redis_encrypted[0].at_rest_encryption_enabled && aws_elasticache_replication_group.redis_encrypted[0].auth_token_update_strategy == "SET"
    error_message = "Restored storage must encrypt data and require Redis AUTH."
  }
  assert {
    condition     = local.active_database_address == "original.db.example" && local.active_redis_endpoint == "original.cache.example" && length(local.redis_auth_secrets) == 0
    error_message = "Provisioning must not send application traffic to restored copies."
  }
}

run "explicit_cutover" {
  command = plan
  variables { environment_name = "prod" }
  assert {
    condition     = local.active_database_address == "encrypted.db.example" && local.active_redis_endpoint == "encrypted.cache.example" && local.redis_auth_secrets[0].name == "REDIS_PASSWORD"
    error_message = "Cutover must switch both endpoints and inject Redis authentication together."
  }
  assert {
    condition     = alltrue([for task in [aws_ecs_task_definition.api, aws_ecs_task_definition.worker] : contains([for secret in jsondecode(task.container_definitions)[0].secrets : secret.name], "REDIS_PASSWORD") && !contains([for env in jsondecode(task.container_definitions)[0].environment : env.name], "REDIS_PASSWORD")])
    error_message = "Both services must receive Redis AUTH via Secrets Manager, never a plaintext task environment value."
  }
}

run "reject_cutover_without_copies" {
  command = plan
  variables { provision_encrypted_storage = false }
  expect_failures = [var.use_encrypted_storage]
}

run "reject_missing_restore_inputs" {
  command = plan
  variables { encrypted_database_snapshot_identifier = null }
  expect_failures = [var.provision_encrypted_storage]
}

run "reject_plaintext_upstream" {
  command = plan
  variables { mem9_source_api_base_url = "http://staging.example/v1alpha2/mem9s" }
  expect_failures = [aws_ecs_task_definition.api, aws_ecs_task_definition.worker]
}

run "reject_unencrypted_database_snapshot" {
  command = plan
  variables {
    provision_encrypted_storage            = true
    encrypted_database_snapshot_identifier = "unencrypted-final"
    redis_migration_snapshot_name          = "redis-final"
    encrypted_redis_auth_token             = "test-redis-auth-token-123"
  }
  override_data {
    target = data.aws_db_snapshot.encrypted_migration[0]
    values = { encrypted = false, engine_version = "8.4.9" }
  }
  expect_failures = [aws_db_instance.mysql_encrypted[0]]
}

run "suspended_staging_has_no_ingress_or_tasks" {
  command = plan
  variables {
    staging_enabled             = false
    provision_encrypted_storage = false
    use_encrypted_storage       = false
    api_certificate_arn         = null
    api_domain_name             = null
    api_desired_count           = 6
    worker_desired_count        = 2
    mem9_source_api_base_url    = "http://legacy-upstream.example/v1alpha2/mem9s"
  }
  assert {
    condition     = length(aws_db_instance.mysql_encrypted) == 0 && length(aws_elasticache_replication_group.redis_encrypted) == 0
    error_message = "An ordinary release must not create or replace storage."
  }
  assert {
    condition     = local.active_database_address == aws_db_instance.mysql.address && local.active_redis_endpoint == aws_elasticache_replication_group.redis.primary_endpoint_address && length(local.redis_auth_secrets) == 0
    error_message = "Default rollout must retain both original endpoints."
  }
  assert {
    condition     = length(aws_lb_listener.https) == 0 && length(aws_vpc_security_group_ingress_rule.alb_https_in) == 0 && aws_ecs_service.api.desired_count == 0 && aws_ecs_service.worker.desired_count == 0
    error_message = "Suspended staging must stay at zero tasks without public ingress, even if old deployment variables request tasks."
  }
}

run "staging_suspension_does_not_stop_production" {
  command = plan
  variables {
    environment_name     = "prod"
    staging_enabled      = false
    api_desired_count    = 6
    worker_desired_count = 2
  }
  assert {
    condition     = aws_ecs_service.api.desired_count == 6 && aws_ecs_service.worker.desired_count == 2 && length(aws_lb_listener.https) == 1
    error_message = "The staging suspension flag must not change production capacity or ingress."
  }
}
