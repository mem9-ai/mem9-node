variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "name_prefix" {
  type    = string
  default = "mem9-analysis"
}

variable "environment_name" {
  description = "Deployment environment name used for resource tags."
  type        = string
  default     = "prod"

  validation {
    condition     = contains(["prod", "staging"], var.environment_name)
    error_message = "environment_name must be either prod or staging."
  }
}

variable "maintenance_mode" {
  description = "Return HTTPS 503 at ingress during an approved storage migration. Task counts are controlled separately so existing work can drain first."
  type        = bool
  default     = false
}

variable "api_desired_count" {
  description = "Desired number of API ECS tasks."
  type        = number
  default     = 6

  validation {
    condition     = var.api_desired_count >= 0 && floor(var.api_desired_count) == var.api_desired_count
    error_message = "api_desired_count must be a non-negative integer."
  }
}

variable "staging_enabled" {
  description = "Staging is suspended by default. Re-enable only after HTTPS, real upstream verification, and protected runtime secrets are ready."
  type        = bool
  default     = false
}

variable "worker_desired_count" {
  description = "Desired number of worker ECS tasks."
  type        = number
  default     = 2

  validation {
    condition     = var.worker_desired_count >= 0 && floor(var.worker_desired_count) == var.worker_desired_count
    error_message = "worker_desired_count must be a non-negative integer."
  }
}

variable "release_id" {
  description = "Git commit SHA that groups the API and worker task definitions into one release."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.release_id))
    error_message = "release_id must be a full 40-character lowercase Git commit SHA."
  }
}

variable "api_image" {
  description = "Immutable API ECR image URI tagged with the release Git commit SHA."
  type        = string

  validation {
    condition     = can(regex(":[0-9a-f]{40}$", var.api_image))
    error_message = "api_image must end with a full 40-character lowercase Git commit SHA tag."
  }
}

variable "worker_image" {
  description = "Immutable worker ECR image URI tagged with the release Git commit SHA."
  type        = string

  validation {
    condition     = can(regex(":[0-9a-f]{40}$", var.worker_image))
    error_message = "worker_image must end with a full 40-character lowercase Git commit SHA tag."
  }
}

variable "api_alb_idle_timeout_seconds" {
  type    = number
  default = 120
}

variable "api_certificate_arn" {
  description = "Issued ACM certificate in this region covering api_domain_name; required for production and enabled staging."
  type        = string
  default     = null
  validation {
    condition     = (var.environment_name == "staging" && !var.staging_enabled) || can(regex("^arn:aws:acm:[a-z0-9-]+:[0-9]{12}:certificate/[a-zA-Z0-9-]+$", var.api_certificate_arn))
    error_message = "Supply the environment's ACM certificate ARN."
  }
}

variable "api_domain_name" {
  description = "Certificate-covered DNS hostname pointing to this environment's ALB. Never use the raw ALB DNS name for HTTPS health checks."
  type        = string
  default     = null
  validation {
    condition     = (var.environment_name == "staging" && !var.staging_enabled) || try(can(regex("^[a-zA-Z0-9][a-zA-Z0-9.-]*\\.[a-zA-Z]{2,}$", var.api_domain_name)) && !endswith(var.api_domain_name, ".elb.amazonaws.com"), false)
    error_message = "Supply a certificate-covered API hostname, without a scheme or path."
  }
}

variable "provision_encrypted_storage" {
  description = "Create parallel encrypted restores without touching existing data. Keep true after creation; prevent_destroy protects both copies."
  type        = bool
  default     = false
  validation {
    condition     = !var.provision_encrypted_storage || (var.encrypted_database_snapshot_identifier != null && var.redis_migration_snapshot_name != null && var.encrypted_redis_auth_token != null)
    error_message = "Encrypted storage provisioning requires the final encrypted RDS snapshot, Redis snapshot, and Redis AUTH token."
  }
}

variable "use_encrypted_storage" {
  description = "Switch application endpoints only after validating the restored data under a write freeze; see the migration runbook."
  type        = bool
  default     = false
  validation {
    condition     = !var.use_encrypted_storage || var.provision_encrypted_storage
    error_message = "Cannot switch to encrypted storage before provisioning it."
  }
  validation {
    condition     = !local.deployment_enabled || var.use_encrypted_storage
    error_message = "Production and enabled staging must use encrypted RDS and Redis. Only suspended staging may retain the original endpoints."
  }
}

variable "encrypted_database_snapshot_identifier" {
  description = "Final encrypted copy of the original database snapshot taken after writers and queues are quiesced."
  type        = string
  default     = null
  validation {
    condition     = var.encrypted_database_snapshot_identifier == null ? true : length(trimspace(var.encrypted_database_snapshot_identifier)) > 0
    error_message = "The database snapshot identifier must not be empty."
  }
}

variable "redis_migration_snapshot_name" {
  description = "Final Redis backup taken during the same write freeze; never restore a stale rehearsal snapshot for cutover."
  type        = string
  default     = null
  validation {
    condition     = var.redis_migration_snapshot_name == null ? true : length(trimspace(var.redis_migration_snapshot_name)) > 0
    error_message = "The Redis snapshot name must not be empty."
  }
}

variable "encrypted_redis_auth_token" {
  description = "AUTH token for the new encrypted Redis group, supplied through protected Terraform variables and Secrets Manager."
  type        = string
  sensitive   = true
  default     = null
  validation {
    condition     = var.encrypted_redis_auth_token == null ? true : can(regex("^[A-Za-z0-9!&#$^<>-]{16,128}$", var.encrypted_redis_auth_token))
    error_message = "Redis AUTH requires 16-128 alphanumeric characters or ! & # $ ^ < > -."
  }
}

variable "analysis_payload_bucket_name" {
  type    = string
  default = "mem9-analysis-payloads"
}

variable "payload_retention_days" {
  type    = number
  default = 7
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "database_subnet_ids" {
  type = list(string)
}

variable "database_name" {
  type    = string
  default = "mem9"
}

variable "database_require_secure_transport" {
  description = "Require MySQL TLS after all application and migration clients have migrated. Disable only during the documented staged rollout or rollback."
  type        = bool
  default     = true
}

variable "redis_transit_encryption_mode" {
  description = "Require Redis TLS. Preferred is retained only for staged rollout or rollback."
  type        = string
  default     = "required"

  validation {
    condition     = contains(["preferred", "required"], var.redis_transit_encryption_mode)
    error_message = "Redis encryption mode must be preferred or required."
  }
}

variable "database_username" {
  type    = string
  default = "mem9"
}

variable "database_password" {
  type      = string
  sensitive = true
}

variable "database_runtime_username" {
  description = "Separately provisioned application account with only SELECT, INSERT, UPDATE and DELETE on the application schema. Never the RDS master user."
  type        = string
  default     = "mem9_runtime"

  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9_]{2,31}$", var.database_runtime_username)) && var.database_runtime_username != var.database_username
    error_message = "Use a distinct runtime account, not the RDS master account."
  }
}

variable "database_runtime_password" {
  description = "Password for the verified DML-only runtime account. Required for active deployments; supply through protected variables."
  type        = string
  sensitive   = true
  default     = null

  validation {
    condition     = var.database_runtime_password == null ? true : length(var.database_runtime_password) >= 32 && var.database_runtime_password != var.database_password
    error_message = "The runtime password must be at least 32 characters and distinct from the master password."
  }
}

variable "app_pepper" {
  type      = string
  sensitive = true
}

variable "go_internal_shared_secret" {
  type      = string
  sensitive = true
}

variable "queue_credential_keyring" {
  type      = string
  sensitive = true

  # Check before publishing AWSCURRENT, including keys retained for decryption.
  # The application also enforces the full keyring schema on startup.
  validation {
    condition = !local.deployment_enabled || try(
      contains(keys(jsondecode(var.queue_credential_keyring).encryption_keys), jsondecode(var.queue_credential_keyring).encryption_kid) &&
      alltrue([for key in values(jsondecode(var.queue_credential_keyring).encryption_keys) :
        can(regex("^[A-Za-z0-9+/]{43}=$", key)) && !can(regex("^A{43}=$", key))
      ]), false
    )
    error_message = "Supply a queue keyring with an active key and no all-zero example keys, including inactive keys."
  }
}

variable "sentry_dsn" {
  type      = string
  sensitive = true
}

variable "mem9_source_api_base_url" {
  type = string
}

variable "go_verify_base_url" {
  type    = string
  default = null
}

variable "mem9_source_request_timeout_ms" {
  type    = number
  default = 10000
}

variable "mem9_source_fetch_retries" {
  type    = number
  default = 2
}

variable "mem9_source_fetch_retry_base_ms" {
  type    = number
  default = 250
}

variable "mem9_source_delete_concurrency" {
  type    = number
  default = 4
}

variable "qwen_api_base_url" {
  type    = string
  default = "https://dashscope.aliyuncs.com/compatible-mode/v1"
}

variable "qwen_model" {
  type = string
}

variable "qwen_request_timeout_ms" {
  type    = number
  default = 120000
}

variable "deep_analysis_chunk_concurrency" {
  type    = number
  default = 5
}

variable "qwen_api_key" {
  type      = string
  sensitive = true
}

variable "deep_analysis_daily_limit_bypass_fingerprints" {
  type      = string
  default   = ""
  sensitive = true
}
