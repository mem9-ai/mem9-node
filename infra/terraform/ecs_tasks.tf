data "aws_subnet" "api_ingress_proxy" {
  for_each = toset(var.public_subnet_ids)
  id       = each.value
}

locals {
  # Upgrade the legacy public endpoint before a credential-bearing first request.
  # All deployed upstream endpoints must use HTTPS, including staging.
  mem9_source_api_base_url = startswith(var.mem9_source_api_base_url, "http://api.mem9.ai/") ? replace(var.mem9_source_api_base_url, "http://api.mem9.ai/", "https://api.mem9.ai/") : var.mem9_source_api_base_url
  go_verify_base_url = coalesce(
    var.go_verify_base_url,
    trimsuffix(local.mem9_source_api_base_url, "/v1alpha2/mem9s"),
  )
}

resource "aws_ecs_task_definition" "api" {
  # New tasks read AWSCURRENT at startup. Promote runtime credentials before
  # registering/releasing either service's new task definition.
  depends_on = [aws_secretsmanager_secret_version.app]

  lifecycle {
    precondition {
      condition     = !local.deployment_enabled || (startswith(local.mem9_source_api_base_url, "https://") && startswith(local.go_verify_base_url, "https://") && startswith(var.qwen_api_base_url, "https://"))
      error_message = "All deployed upstream endpoints must use HTTPS before deploying API/worker tasks."
    }
  }

  family                   = "${var.name_prefix}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  skip_destroy             = true
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.service_runtime["api"].arn

  container_definitions = jsonencode([
    {
      name      = "api"
      image     = var.api_image
      essential = true

      portMappings = [
        {
          containerPort = 3000
          hostPort      = 3000
          protocol      = "tcp"
        }
      ]

      secrets = concat(local.redis_auth_secrets, [
        {
          name      = "DATABASE_URL"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:DATABASE_URL::"
        },
        {
          name      = "APP_PEPPER"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:APP_PEPPER::"
        },
        {
          name      = "GO_INTERNAL_SHARED_SECRET"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:GO_INTERNAL_SHARED_SECRET::"
        },
        {
          name      = "QUEUE_CREDENTIAL_KEYRING"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:QUEUE_CREDENTIAL_KEYRING::"
        },
        {
          name      = "SENTRY_DSN"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:SENTRY_DSN::"
        },
        {
          name      = "QWEN_API_KEY"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:QWEN_API_KEY::"
        },
        {
          name      = "DEEP_ANALYSIS_DAILY_LIMIT_BYPASS_FINGERPRINTS"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:DEEP_ANALYSIS_DAILY_LIMIT_BYPASS_FINGERPRINTS::"
        }
      ])

      environment = [
        # Tasks accept ingress only from the ALB security group. Trust only its
        # subnets; never trust all forwarded headers or a client-supplied hop.
        { name = "PREAUTH_TRUSTED_PROXY_CIDRS", value = join(",", [for subnet in data.aws_subnet.api_ingress_proxy : subnet.cidr_block]) },
        { name = "MEM9_SOURCE_API_BASE_URL", value = local.mem9_source_api_base_url },
        { name = "UPSTREAM_HTTPS_REQUIRED", value = "true" },
        { name = "MEM9_SOURCE_PAGE_SIZE", value = "200" },
        { name = "MEM9_SOURCE_REQUEST_TIMEOUT_MS", value = tostring(var.mem9_source_request_timeout_ms) },
        { name = "MEM9_SOURCE_FETCH_RETRIES", value = tostring(var.mem9_source_fetch_retries) },
        { name = "MEM9_SOURCE_FETCH_RETRY_BASE_MS", value = tostring(var.mem9_source_fetch_retry_base_ms) },
        { name = "MEM9_SOURCE_DELETE_CONCURRENCY", value = tostring(var.mem9_source_delete_concurrency) },
        { name = "NODE_ENV", value = "production" },
        { name = "PORT", value = "3000" },
        { name = "DATABASE_TLS_CA_FILE", value = "/app/prisma/certs/rds-global-bundle.pem" },
        { name = "TAXONOMY_VERSION", value = "v3" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "S3_BUCKET_ANALYSIS_PAYLOADS", value = aws_s3_bucket.analysis_payloads.bucket },
        { name = "SQS_ANALYSIS_BATCH_QUEUE_URL", value = aws_sqs_queue.analysis_batch.url },
        { name = "SQS_ANALYSIS_LLM_QUEUE_URL", value = aws_sqs_queue.analysis_llm.url },
        { name = "JOB_RESULT_TTL_SECONDS", value = "86400" },
        { name = "PAYLOAD_RETENTION_DAYS", value = tostring(var.payload_retention_days) },
        { name = "DEFAULT_BATCH_SIZE", value = "100" },
        { name = "MAX_BATCH_MEMORIES", value = "100" },
        { name = "MAX_BATCH_BYTES", value = "1048576" },
        { name = "GO_VERIFY_MODE", value = "remote" },
        { name = "GO_VERIFY_BASE_URL", value = local.go_verify_base_url },
        { name = "LOG_LEVEL", value = "info" },
        { name = "REDIS_URL", value = "rediss://${local.active_redis_endpoint}:6379" }
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.api.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])

  tags = {
    Release = var.release_id
    Service = "api"
  }
}

resource "aws_ecs_task_definition" "worker" {
  depends_on = [aws_secretsmanager_secret_version.app]

  lifecycle {
    precondition {
      condition     = !local.deployment_enabled || (startswith(local.mem9_source_api_base_url, "https://") && startswith(local.go_verify_base_url, "https://") && startswith(var.qwen_api_base_url, "https://"))
      error_message = "All deployed upstream endpoints must use HTTPS before deploying API/worker tasks."
    }
  }

  family                   = "${var.name_prefix}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  skip_destroy             = true
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.service_runtime["worker"].arn

  container_definitions = jsonencode([
    {
      name      = "worker"
      image     = var.worker_image
      essential = true

      portMappings = [
        {
          containerPort = 3001
          hostPort      = 3001
          protocol      = "tcp"
        }
      ]

      secrets = concat(local.redis_auth_secrets, [
        {
          name      = "DATABASE_URL"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:DATABASE_URL::"
        },
        {
          name      = "APP_PEPPER"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:APP_PEPPER::"
        },
        {
          name      = "GO_INTERNAL_SHARED_SECRET"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:GO_INTERNAL_SHARED_SECRET::"
        },
        {
          name      = "QUEUE_CREDENTIAL_KEYRING"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:QUEUE_CREDENTIAL_KEYRING::"
        },
        {
          name      = "SENTRY_DSN"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:SENTRY_DSN::"
        },
        {
          name      = "QWEN_API_KEY"
          valueFrom = "${aws_secretsmanager_secret.app.arn}:QWEN_API_KEY::"
        }
      ])

      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "WORKER_HEALTH_PORT", value = "3001" },
        { name = "TAXONOMY_VERSION", value = "v3" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "MEM9_SOURCE_API_BASE_URL", value = local.mem9_source_api_base_url },
        { name = "UPSTREAM_HTTPS_REQUIRED", value = "true" },
        { name = "MEM9_SOURCE_PAGE_SIZE", value = "200" },
        { name = "MEM9_SOURCE_REQUEST_TIMEOUT_MS", value = tostring(var.mem9_source_request_timeout_ms) },
        { name = "MEM9_SOURCE_FETCH_RETRIES", value = tostring(var.mem9_source_fetch_retries) },
        { name = "MEM9_SOURCE_FETCH_RETRY_BASE_MS", value = tostring(var.mem9_source_fetch_retry_base_ms) },
        { name = "MEM9_SOURCE_DELETE_CONCURRENCY", value = tostring(var.mem9_source_delete_concurrency) },
        { name = "QWEN_API_BASE_URL", value = var.qwen_api_base_url },
        { name = "QWEN_MODEL", value = var.qwen_model },
        { name = "QWEN_REQUEST_TIMEOUT_MS", value = tostring(var.qwen_request_timeout_ms) },
        { name = "DEEP_ANALYSIS_CHUNK_CONCURRENCY", value = tostring(var.deep_analysis_chunk_concurrency) },
        { name = "DATABASE_TLS_CA_FILE", value = "/app/prisma/certs/rds-global-bundle.pem" },
        { name = "S3_BUCKET_ANALYSIS_PAYLOADS", value = aws_s3_bucket.analysis_payloads.bucket },
        { name = "SQS_ANALYSIS_BATCH_QUEUE_URL", value = aws_sqs_queue.analysis_batch.url },
        { name = "SQS_ANALYSIS_LLM_QUEUE_URL", value = aws_sqs_queue.analysis_llm.url },
        { name = "JOB_RESULT_TTL_SECONDS", value = "86400" },
        { name = "LOG_LEVEL", value = "info" },
        { name = "GO_VERIFY_MODE", value = "remote" },
        { name = "GO_VERIFY_BASE_URL", value = local.go_verify_base_url },
        { name = "REDIS_URL", value = "rediss://${local.active_redis_endpoint}:6379" }
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.worker.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])

  tags = {
    Release = var.release_id
    Service = "worker"
  }
}
