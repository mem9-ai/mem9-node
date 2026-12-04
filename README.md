# Memories Dashboard Analysis Service

Async, batch-based backend for browser-uploaded MEM9 memories. The browser sends `x-mem9-api-key` plus memory batches to the Node service, the API stores batch payloads in S3, enqueues work to SQS, and the worker writes incremental progress and aggregates into Redis while MySQL holds only durable metadata and state.

## Monorepo Layout

```text
apps/
  api/       NestJS + Fastify HTTP API
  worker/    NestJS standalone SQS worker
packages/
  config/    typed env loading
  contracts/ shared DTOs/contracts/enums
  shared/    fingerprinting, Prisma/Redis/AWS adapters, analyzer logic
prisma/      schema, migration, seed
infra/       Terraform skeleton
scripts/     local bootstrap helpers
```

## Local Development

Use Node 22 before installing dependencies. This repo ships [`.nvmrc`](/Users/bosn/git/mem9-node/.nvmrc) and the workspace scripts assume that runtime.

1. `nvm use` or otherwise switch to Node 22
2. `cp .env.example .env`
3. `docker compose up -d`
4. `pnpm install`
5. `pnpm prisma:generate`
6. `pnpm migrate`
7. `pnpm seed`
8. `pnpm dev`

API docs: [http://127.0.0.1:3000/docs](http://127.0.0.1:3000/docs)

Worker health: `http://127.0.0.1:3001/health/live`

API keys are verified against `GO_VERIFY_BASE_URL` on every authenticated request.
Run the local Go API with a valid key; `GO_VERIFY_MODE=noop` is no longer supported.
Only development/test loopback endpoints may use HTTP. Deployed and external
upstreams require HTTPS even if `UPSTREAM_HTTPS_REQUIRED=false` is supplied.

Explicitly supply `DATABASE_URL`, `APP_PEPPER`, and `GO_INTERNAL_SHARED_SECRET`
in the application environment; there are no credential fallbacks. Production
rejects the example database credentials, development pepper, and placeholder
secrets. Keep existing valid deployment credentials unchanged, especially
`APP_PEPPER`, which determines ownership of existing reports. Check both API and
worker configuration before deploying stricter validation. `pnpm dev` and
`pnpm seed` load a local `.env` when present (exported variables take precedence).
Seed validates database configuration before connecting.

## Main Commands

- Install: `pnpm install`
- Generate Prisma client: `pnpm prisma:generate`
- Apply migrations: `pnpm migrate`
- Seed data: `pnpm seed`
- Start API + worker in watch mode: `pnpm dev`
- Lint: `pnpm lint`
- Typecheck: `pnpm typecheck`
- Test: `pnpm test`
- Build artifacts only: `pnpm build`
- Build and upload Sentry sourcemaps: `pnpm build:with-sourcemaps`
- Verify: `pnpm verify`

Sentry error reporting uses `SENTRY_DSN`. Supply `SENTRY_AUTH_TOKEN` only to the
process running `pnpm build:with-sourcemaps` or `pnpm sentry:sourcemaps`, using a
build secret or your credential manager. Do not put this token in application
environment files, Terraform variables, or ECS runtime secrets. The deployment
workflows currently build images without uploading sourcemaps.

API and worker error events use a shared SDK-side allowlist: retain release,
process, request ID, error code, and stack locations; omit raw exception messages,
request data, user data, extra context, source snippets, breadcrumbs, and attachments.
Sentry logs and transactions are disabled. This does not erase existing Sentry
records or change internal database diagnostics and application log retention.

Snapshot storage rejects objects above 32 MiB. Gzip JSON decoding is asynchronous
and rejects decoded output above 64 MiB (`PAYLOAD_TOO_LARGE`); downloads enforce
the limit while streaming even without a trustworthy Content-Length. Writers
apply the same limits. Oversized historical snapshots fail without truncation.
Public processing failures expose fixed messages and error codes; reads also mask
legacy raw error messages in database records and Redis progress events.

## Production Deployment

Pull requests run application and Terraform checks. Production is released
manually from the current `main` commit; one workflow builds immutable API and
worker images, applies Terraform, and waits for ECS. Rollback automatically
selects the previous recorded task-definition pair. See [Production
deployment](docs/production-deployment.md) for setup and operating details.

## API Flow

### Create a job

```bash
curl -X POST http://127.0.0.1:3000/v1/analysis-jobs \
  -H 'content-type: application/json' \
  -H 'x-mem9-api-key: your-mem9-key' \
  -d '{
    "dateRange": {
      "start": "2025-12-12T00:00:00Z",
      "end": "2026-03-12T23:59:59Z"
    },
    "expectedTotalMemories": 1500,
    "expectedTotalBatches": 15,
    "batchSize": 100,
    "options": {
      "lang": "zh-CN",
      "taxonomyVersion": "v3",
      "llmEnabled": false,
      "includeItems": true,
      "includeSummary": true
    }
  }'
```

### Upload a batch

```bash
curl -X PUT http://127.0.0.1:3000/v1/analysis-jobs/aj_xxx/batches/1 \
  -H 'content-type: application/json' \
  -H 'x-mem9-api-key: your-mem9-key' \
  -d '{
    "memoryCount": 2,
    "memories": [
      {
        "id": "m_001",
        "content": "我最近在做 AI agent 产品",
        "createdAt": "2026-03-01T10:00:00Z",
        "metadata": {}
      },
      {
        "id": "m_002",
        "content": "今天很开心",
        "createdAt": "2026-03-02T10:00:00Z",
        "metadata": {}
      }
    ]
  }'
```

### Poll snapshot and updates

```bash
curl -H 'x-mem9-api-key: your-mem9-key' \
  http://127.0.0.1:3000/v1/analysis-jobs/aj_xxx

curl -H 'x-mem9-api-key: your-mem9-key' \
  'http://127.0.0.1:3000/v1/analysis-jobs/aj_xxx/updates?cursor=0'
```

## Privacy Guarantees

- No plaintext MEM9 API key is stored in MySQL, Redis, S3 metadata, or logs.
- No raw memory content is stored in MySQL.
- Raw memory bodies are stored only in temporary gzipped S3 objects.
- Durable state in MySQL contains metadata, policies, jobs, batches, taxonomy, and audit metadata.
- Redis stores ephemeral progress, aggregate data, batch summaries, dedupe sets, and locks.

## Known Local Constraints

- Runtime should use Node 22 or the provided Dockerfiles.
- Full `pnpm migrate` and `pnpm seed` require MySQL/Redis/LocalStack to be running.
- The worker health server is intentionally minimal; ECS readiness should normally be driven by container health and queue lag metrics.

Production Redis configuration requires a nonblank `REDIS_PASSWORD` and a
`rediss://` endpoint. API and worker fail startup if either is missing or invalid;
local development/test Redis may remain passwordless. Verify the deployed Redis
AUTH/TLS settings and secret injection before releasing this validation.

Swagger UI and OpenAPI JSON/YAML routes are registered only in development and
test; production does not expose `/docs`, `/docs-json` or `/docs-yaml`.
