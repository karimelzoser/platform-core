# Observability runbook

Queue item 20 foundation: structured logs, Prometheus metrics, trace
propagation, health/readiness, alert rules as code. This document says
what exists, how to wire scraping, and what each alert means in plain
words with first checks. Nothing here deploys a Prometheus/Grafana
stack; scrape wiring and alert delivery remain operator/Karim items
(docs/DEPLOYMENT_AND_DR.md, pending section).

## What exists

### Logs

One shared logger (`@platform/observability`) for API and worker. Every
line is one JSON object on stdout (warn/error on stderr):
`timestamp, level, service, event` plus fields. `LOG_LEVEL`
(`debug|info|warn|error`, default `info`) controls verbosity.

- API: `http_request_completed` per request (method, route group,
  status, duration, request/correlation/trace ids), `span_completed`
  for command execution, `api_started`, `readiness_down`.
- Worker: `worker_started`, processor batch spans at debug,
  `span_completed` for commands, `provider.call` spans, processor and
  coordination failures at error, `outbox_event_published` at debug.
- Redaction is enforced in the logger: credential keys/values reuse the
  audit sanitizer; payload-shaped fields (body, headers, payload,
  email, phone, name, address, ip, user agent) are dropped; email and
  phone shapes in strings are masked. `tenantId` and correlation/trace
  ids are kept on purpose — they are how one request is followed.
  Never log payloads anyway; redaction is a safety net, not permission.

### Metrics

`GET /metrics` on the API and on the worker loopback health server,
Prometheus text format. Access: `METRICS_TOKEN` Bearer token when set;
loopback callers only when unset. Never public unauthenticated — do
not route `/metrics` through the public ingress without the token.

Series (all labelled `service=api|worker`, never tenant/user ids):

- RED: `platform_http_requests_total{route,method,status}`,
  `platform_http_request_duration_seconds{route,method}` histogram.
  Route is a coarse group (`v1/customers`), never a raw path.
- Commands/spans: `platform_command_duration_seconds{action,status}`,
  `platform_span_duration_seconds{span,status}`,
  `platform_provider_call_duration_seconds{connector,actionType,status}`.
- Worker: `platform_worker_processor_runs_total{processor,status}`,
  `platform_worker_processor_duration_seconds{processor}`,
  `platform_worker_processor_degraded{processor}`.
- Queues (scrape-time snapshot, migration 0062 aggregate function —
  counts/ages across tenants, no identifying labels):
  `platform_outbox_unpublished`, `platform_outbox_failed`,
  `platform_outbox_oldest_unpublished_age_seconds`,
  `platform_automation_runs_due`, `platform_webhook_deliveries_pending/dead`,
  `platform_developer_webhook_deliveries_pending/dead`,
  `platform_stuck_open_dead_letters`,
  `platform_stuck_oldest_dead_letter_age_seconds`,
  `platform_stuck_provider_actions`,
  `platform_stuck_dead_letter_provider_actions`,
  `platform_queue_snapshot_ok` (0 = snapshot query failed; queue
  numbers are then absent, not stale).
- Process/DB: `platform_process_uptime_seconds`,
  `platform_process_resident_memory_bytes`,
  `platform_process_heap_used_bytes`,
  `platform_db_pool_connections{state=total|idle|waiting}`.
- Backup hook: `platform_backup_marker_present`,
  `platform_backup_age_seconds` when `BACKUP_MARKER_FILE` is set and
  the backup job touches that file on success. Wired by the deployment
  slice (item 22): compose mounts `docker/vps/ops-state` at
  `/srv/platform/ops` for API+worker, and `scripts/vps/backup.sh` writes
  the marker there only after dump + verification + encryption + offsite
  succeed (docs/DEPLOYMENT_AND_DR.md).

Scrape wiring example (operator-owned, not in compose yet):

```yaml
scrape_configs:
  - job_name: platform-api
    metrics_path: /metrics
    authorization: { credentials: '<METRICS_TOKEN>' }
    static_configs: [{ targets: ['api:3001'] }]
  - job_name: platform-worker
    metrics_path: /metrics
    authorization: { credentials: '<METRICS_TOKEN>' }
    static_configs: [{ targets: ['127.0.0.1:3002'] }] # same host only
```

The worker health/metrics server binds loopback only by design. A
scraper must run on the same host/network namespace, or the operator
deliberately adds a private route plus `METRICS_TOKEN`. Do not publish
the worker port publicly.

### Tracing

W3C `traceparent` in/out at the API edge (response header echoes it).
The trace id rides the existing correlation path: request context ->
command context -> `platform.outbox_events.trace_id` (migration 0062;
rows without one derive the id deterministically from the correlation
id) -> worker event envelope `traceId` + NATS `traceparent` header ->
automation/provider spans. Span timing is logs + histograms above.

OpenTelemetry export is optional and off by default: set
`OTEL_EXPORTER_OTLP_ENDPOINT` to a collector (base URL or full
`/v1/traces` path) and finished command/provider spans POST as
OTLP/JSON, fire-and-forget and bounded. Nothing requires a vendor.

### Health

- `GET /health` — legacy process-up shape (existing probes).
- `GET /health/live` — liveness, no dependency checks.
- `GET /health/ready` — readiness with per-component status/latency.
  API: database + OPA critical; NATS/Temporal TCP reachability (when
  `NATS_URL`/`TEMPORAL_ADDRESS` are set for the API) and AI gateway
  non-critical. Worker: database + NATS + Temporal coordination
  critical; degraded processors non-critical. A failed critical probe
  is `down`/503; a failed optional probe is `degraded`/200;
  unconfigured optional dependencies report `not_configured` and do
  not block readiness.
- Admin panel: worker/NATS/Temporal show real state when
  `WORKER_HEALTH_FILE` points both processes at one shared-volume file
  (worker writes an atomic snapshot every 15s; API reads it, fresh =
  under 90s). Without that shared file they stay honestly `unknown`.
  Deployment must mount the shared volume and set the env on both
  services; until then the panel behaviour is unchanged.

## Alerts

SLO targets and error-budget burn alerts are defined in docs/SLO.md
(typed source: `packages/observability/src/slo.ts`); capacity limits
and scaling levers are in docs/CAPACITY.md.

Rules live in `ops/prometheus/alerts.yml` (not deployed). Severity
`page` = act now, `ticket` = same working day. Thresholds are starting
points; tune them on real traffic instead of silencing them.

### PlatformApiHighErrorRate

Users are hitting server errors. First checks: API logs filtered to
`level=error` (route group + trace id), `/health/ready` components,
recent deploy/config change, database and OPA reachability.

### PlatformApiP95LatencyHigh

One route group got slow. First checks: the `route` label, command
duration histogram for the actions behind it, DB pool waiting count,
provider-call duration if the route waits on a provider.

### PlatformApiDown

The scraper cannot reach the API at all. First checks: container/process
state, `/health/live` from the host, ingress, disk/memory pressure.

### PlatformOutboxLag

Committed events are not reaching NATS: automations, campaigns and
developer webhooks stall behind it. First checks: worker
`outbox-publisher` processor state in worker `/health/ready`, NATS
connection in the worker snapshot, worker error logs.

### PlatformOutboxFailed

Events exhausted publish attempts and became dead letters. First
checks: Admin stuck-items / dead letters for the error, then NATS.
These need a human decision; they do not self-heal.

### PlatformWebhookDeadDeliveries

Inbound provider webhooks or outbound developer webhooks died after
retries. First checks: stuck-items, provider/endpoint health,
signature or endpoint changes. Customer messages may be missing —
treat inbound dead letters as data-loss risk until replayed.

### PlatformStuckItemsOld

Dead letters sit unresolved over an hour. First checks: Admin
stuck-items totals and oldest item, owning module runbook. Age, not
count, is the signal: fresh failures that resolve are normal.

### PlatformAutomationDueBacklog

Automation runs are due but not advancing. First checks: worker
`automation-runs` processor degraded state, OPA reachability (actions
authorize through it), worker error logs for the run failures.

### PlatformQueueSnapshotFailing

The metrics queue query itself fails (usually database trouble or the
0062 migration missing). Queue alerts are blind while this fires.
First checks: database health, migration state.

### PlatformWorkerDown

Worker unreachable: outbox, webhooks, automations and provider actions
all stop. First checks: container/process state, worker
`/health/live` on loopback, host resources. API keeps accepting work;
queues grow until the worker returns.

### PlatformWorkerProcessorDegraded

One processor keeps failing and backing off. First checks: the
`processor` label, worker error logs for that processor, its
dependency (NATS, provider, OPA). Others keep running by design.

### PlatformBackupStale

No successful backup marker in 25 hours (or the marker vanished).
First checks: backup job schedule/logs (`ops/systemd/` or `ops/cron/`),
disk space, offsite copy, `scripts/vps/verify-backup.sh` on the newest
backup. The job and marker are wired in-repo (item 22); until the timer
is installed on the host and alert delivery exists, silence here is not
proof of backups.

### PlatformDiskAlmostFull

Root filesystem under 15% free: database, media, logs and backups
compete for it. First checks: largest directories, log rotation,
backup retention, Docker image/volume growth. Needs node_exporter (or
equivalent) in the deployment slice; silent until then.

## Environment summary

`LOG_LEVEL`, `METRICS_TOKEN`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
`WORKER_HEALTH_FILE`, `BACKUP_MARKER_FILE` (API + worker);
`NATS_URL`, `TEMPORAL_ADDRESS` (API readiness probes only). See
`docs/ENVIRONMENT_CONTRACT.md`.
