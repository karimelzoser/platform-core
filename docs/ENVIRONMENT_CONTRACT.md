# Environment Contract

Ship `.env.example` with names only.

Suggested variables:

## Core

- APP_ENV (required, no default: `development` | `test` | `production`; API,
  worker, and AI gateway refuse to boot when it is missing or unknown)
- ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES (development/test only; boot is
  refused when true with `APP_ENV=production`)
- APP_NAME
- APP_PUBLIC_URL
- ADMIN_PUBLIC_URL
- API_PUBLIC_URL
- LOG_LEVEL (`debug|info|warn|error`, default `info`; shared JSON logger
  in API and worker)
- API*INTERNAL_URL (server-only URL used by the Next.js workspace to call the API; never expose it as `NEXT_PUBLIC*\*`)

## PostgreSQL

- DATABASE_HOST
- DATABASE_PORT
- DATABASE_NAME
- DATABASE_USER
- DATABASE_PASSWORD
- MIGRATOR_DATABASE_USER
- MIGRATOR_DATABASE_PASSWORD

## Valkey

- VALKEY_HOST
- VALKEY_PORT
- VALKEY_PASSWORD

## NATS

- NATS_URL
- NATS_USER
- NATS_PASSWORD

## Temporal

- TEMPORAL_ADDRESS
- TEMPORAL_NAMESPACE

## Keycloak

- KEYCLOAK_ISSUER
- KEYCLOAK_JWKS_URL
- KEYCLOAK_CLIENT_ID
- KEYCLOAK_CLIENT_SECRET where needed

## OPA

- OPA_URL

## Observability (queue item 20, see docs/OBSERVABILITY.md)

- METRICS_TOKEN (API + worker; Bearer token for `/metrics`. Unset =
  loopback scrapers only. Never route `/metrics` publicly without it)
- OTEL_EXPORTER_OTLP_ENDPOINT (optional; unset = no trace export.
  Collector base URL or full `/v1/traces` path)
- WORKER_HEALTH_FILE (API + worker; shared-volume worker health
  snapshot the admin panel reads. Unset = worker shows unknown)
- BACKUP_MARKER_FILE (API + worker; file the backup job touches on
  success, rendered as backup-age gauges. Unset = no backup series.
  Deployment wires it to the shared ops-state mount:
  `/srv/platform/ops/backup-marker`, host side
  `docker/vps/ops-state/backup-marker`)
- NATS_URL / TEMPORAL_ADDRESS on the API are readiness probes only;
  the API does not connect to either

## API abuse controls

- CORS_ALLOWED_ORIGINS (comma-separated bare origins; empty = deny all
  browser origins, the production default)
- TRUST_PROXY (true only behind the trusted Caddy ingress)
- DATABASE_POOL_MAX (per-process DB pool size, default 10; see docs/CAPACITY.md)
- RATE_LIMIT_GLOBAL_PER_MINUTE
- RATE_LIMIT_WEBHOOK_PER_MINUTE (per connection + IP)
- RATE_LIMIT_AUTH_PER_MINUTE (organization creation / invitation acceptance)

## AI Gateway

- AI_GATEWAY_URL
- AI_GATEWAY_SERVICE_TOKEN (required in production; presented as a Bearer
  token by internal callers)
- AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV (explicit local-development opt-out;
  ignored in production)
- AI_GATEWAY_TENANT_ALLOWLIST (comma-separated tenant UUIDs; empty denies
  every tenant in production)
- AI_GATEWAY_MODELS_JSON (allowlisted models; provider keys by
  api_key_env / env:NAME secret reference only, never inline)
- AI_GATEWAY_ALLOWED_CAPABILITIES (subset of chat,tool_proposals)
- AI_GATEWAY_TENANT_BUDGETS_JSON, AI_GATEWAY_DEFAULT_DAILY_BUDGET,
  AI_GATEWAY_DEFAULT_MONTHLY_BUDGET, AI_GATEWAY_BUDGET_CURRENCY
  (budget caps default to zero: no spend until configured)
- AI_GATEWAY_MAX_TOKENS_CEILING, AI_GATEWAY_TEMPERATURE_CEILING,
  AI_GATEWAY_MAX_INPUT_CHARS, AI_GATEWAY_CIRCUIT_BREAKER_THRESHOLD,
  AI_GATEWAY_CIRCUIT_BREAKER_COOLDOWN_SECONDS
- AI_GATEWAY_ENABLE_FAKE_PROVIDER (development/test only; refused in
  production)

See docs/AI_GATEWAY.md for the full gateway contract.

## Knowledge / RAG

- ENABLE_FAKE_EMBEDDER (API; deterministic labelled test embedder for
  development/evaluation only, refused when APP_ENV=production. With it off
  and no real embedding provider configured, knowledge retrieval is
  keyword-only and responses say so. No embedding provider key exists yet;
  none is fabricated.)

See docs/KNOWLEDGE_RAG.md for the knowledge contract.

## AI Operators

- AI_GATEWAY_URL + AI_GATEWAY_SERVICE_TOKEN (API; enables the operator
  runtime's gateway client. Unset = operators fail closed with a
  provider-unavailable handover; the API never reads a model key itself.)
- ENABLE_FAKE_OPERATOR_PROVIDER (API; deterministic labelled test provider
  for development only, refused when APP_ENV=production. Never provider
  proof.)

See docs/AI_OPERATORS.md for the operator contract.

## Deployment / backup / DR (queue item 22, see docs/DEPLOYMENT_AND_DR.md)

Operator env file only (`docker/vps/.env`); preflight enforces these and
never prints values.

- DEPLOY_EDGE (`external` = Traefik owns 80/443, loopback 3300/3301 only,
  the production default; `caddy` = clean-VPS TLS edge; `none`)
- PLATFORM_DB_NAME / PLATFORM_EXPECTED_DB_NAME / PLATFORM_EXPECTED_HOSTNAME
  (wrong-target guards for deploy/backup/restore)
- PLATFORM_IMAGE_TAG (commit-SHA tag set by deploy.sh; never `latest`)
- BACKUP_DIR, BACKUP_RETENTION_DAYS, BACKUP_RETENTION_MIN_KEEP
- BACKUP_ENCRYPTION (`none|age|gpg`), BACKUP_AGE_RECIPIENT[_FILE],
  BACKUP_GPG_RECIPIENT (public recipients only; private keys operator-held)
- BACKUP_OFFSITE_CMD (`rclone|scp|rsync`), BACKUP_OFFSITE_TARGET
  (unset = offsite disabled, warned every run)
- PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER (developer webhook
  signing root key; required in production, seeded by install.sh)

## Media

- MEDIA_DRIVER
- MEDIA_LOCAL_ROOT
- S3-compatible variables for future object storage

Do not expose server-only values through Next.js public environment variables.
