# Capacity model

Queue item 21 foundation. What limits exist today, what breaks first
as load grows, and which lever to pull. Numbers are from the code as
of this slice; anything not measured is labelled an estimate or an
unknown. Load evidence lives in `scripts/perf/` (see its README for
how to run against a disposable stack); SLOs are in docs/SLO.md.

## Shape of the system

Modular monolith: one API process type, one worker process type,
PostgreSQL (canonical state, RLS), Valkey, NATS JetStream, Temporal,
Keycloak, OPA — Docker Compose on one VPS today. Every tenant-scoped
operation runs in a transaction on one pooled connection with
transaction-local RLS context. Provider calls happen after commit
through the worker/outbox. There is no horizontal scaling in
production yet; the levers below are ordered by when they become
necessary, not by fashion.

## Limits that exist today

### Per-request / per-tenant bounds (already enforced)

- List endpoints: `limit` ≤ 100, `offset` ≤ 100,000, search ≤ 200
  chars (`apps/api/src/list-query.ts`). No unbounded list responses on
  operator surfaces.
- Campaign audience: ≤ 10,000 customer ids per manual audience;
  batch size ≤ 10,000; per-campaign `rateLimitPerMinute` caps
  dispatch (default 60/min). Schedule/audience writes are chunked
  multi-row inserts (500 rows/statement) since this slice.
- Plan quotas (`packages/billing`): metered usage (AI operator runs,
  campaign recipients, …) is quota-checked per tenant plan —
  hard-stop or allow-overage by plan/meter. This is the per-tenant
  fairness lever that already exists; rate limits below are per-IP,
  not per-tenant.
- Knowledge search limit is capped (`MAX_SEARCH_LIMIT`); message
  history pages are capped (500); templates list capped (200).

### Rate limits (per API instance, in-process)

| Bucket                                     | Default                                    | Key             |
| ------------------------------------------ | ------------------------------------------ | --------------- |
| Global                                     | 6,000/min (`RATE_LIMIT_GLOBAL_PER_MINUTE`) | source IP       |
| Webhook ingress                            | 300/min (`RATE_LIMIT_WEBHOOK_PER_MINUTE`)  | connection + IP |
| Auth-adjacent (org create / invite accept) | 60/min (`RATE_LIMIT_AUTH_PER_MINUTE`)      | source IP       |
| Developer API keys                         | 600/min                                    | API key         |

Counters are in-process: N API replicas multiply the effective limit
by N, and web-app server-side calls aggregate under one source IP.
Moving counters to Valkey is required before running multiple API
replicas (already documented in `http-abuse-controls.ts`).

### Database pool

`DATABASE_POOL_MAX` per process (default 10, bounded 1–100) for API
and worker separately, with a 10s connection-acquire timeout so
saturation fails fast instead of queueing unboundedly, and 30s idle
timeout. Total connections = (API replicas + worker replicas) × pool
size, plus migrations/admin. Keep the total well under PostgreSQL
`max_connections` (default 100 on a stock install — verify on the
actual server; that value is an unknown until checked there).
Pool saturation is visible as `platform_db_pool_connections{state=
"waiting"}`; sustained waiting > 0 is the signal to raise the pool or
add replicas, in that order of cheapness — but only if PostgreSQL CPU
is not already the bottleneck.

### Worker throughput bounds

Processors claim bounded batches with leases (outbox 25, automation
due runs 50, webhook/outbound/provider/developer deliveries 25,
ticket SLA 100) and run concurrently under the processor supervisor
with per-processor backoff. Backpressure is therefore structural:
queues live in PostgreSQL tables (outbox, deliveries, runs), claim
queries are indexed, and a slow provider backs up its own queue
instead of blocking the API. Queue depth/age gauges and alerts are
in docs/OBSERVABILITY.md. Campaign dispatch additionally honours the
per-campaign rate limit and send windows; automation due-processing
is the lag SLO surface (docs/SLO.md).

## What breaks first (expected order, to be confirmed by load tests)

1. **Single PostgreSQL instance** — CPU/IO on the hot tables
   (messages, conversations, usage_records, outbox). Inbox search
   (`ILIKE '%…%'` over customer fields, contact points and message
   bodies) has no trigram index and will seq-scan per tenant as data
   grows; analytics overview aggregates 28 metrics per request (one
   UNION ALL round trip since this slice, but still 28 scans).
2. **API pool saturation** during analytics/inbox peaks — visible via
   pool waiting gauge before users see errors, thanks to the acquire
   timeout turning queueing into fast failures.
3. **Worker lag** on provider slowdowns: queues grow, lag SLOs burn,
   but the API keeps accepting work. This is by design; the failure
   mode to watch is dead-letter growth, not latency.
4. **In-process rate limiter** correctness once API replicas > 1
   (limits multiply), and per-IP fairness once many tenants share the
   web tier's source IP.
5. **Disk** — media, logs, backups and the database share the VPS
   volume; the disk alert exists but node_exporter wiring is owed to
   the deployment slice.

## Scaling levers, in order

1. Tune `DATABASE_POOL_MAX` + PostgreSQL memory/IO on the existing
   host; add the trigram (`pg_trgm`) indexes for customer/message
   search when search latency shows up in the p95 (extension
   availability on the production image must be verified first).
2. Analytics rollups/materialised aggregates if overview p95 breaks
   its SLO at real data volume (docs/ANALYTICS.md already records
   this as the deferred step; the UNION ALL change buys time).
3. Worker replicas — claim/lease design already supports competing
   workers; watch provider rate limits and OPA throughput.
4. API replicas — only after rate-limit counters move to Valkey and
   pool math is redone.
5. Read replica for analytics/reporting; connection pooler
   (PgBouncer) if connection count, not CPU, becomes the limit.
6. Split services only with measured evidence and an ADR (AGENTS.md
   rule 14).

## Cost drivers

- Provider spend dominates variable cost: WhatsApp/template messages,
  AI operator model calls, embeddings — all metered per tenant
  (`usage_records`) and quota-gated by plan, which is what makes the
  cost attributable and cappable per tenant.
- Infrastructure is currently one VPS; the step costs are a bigger
  host, then managed PostgreSQL/backups, then replicas. No per-request
  platform fees exist in the current topology.
- Campaign sends are the spikiest driver: a 50k-recipient campaign at
  the default 60/min rate limit takes ~14 hours to dispatch — rate
  limit, provider tier and send window are commercial decisions, not
  just technical ones.

## Honest unknowns

- No production load test has been run (and must not be run against
  production): normal/peak/burst/soak/saturation evidence against a
  disposable stack with production-like data volume is still owed —
  the harness in `scripts/perf/` is the tool, staging is the missing
  input. In-process baselines from this slice are JS-side floors,
  labelled not-production wherever recorded.
- PostgreSQL `max_connections`, host CPU/RAM/IO headroom and Valkey/
  NATS/Temporal limits on the production VPS are unverified here.
- Provider rate limits (Meta WhatsApp tiers, AI gateway throughput)
  will cap campaign/automation throughput before our own code does;
  exact tiers depend on the connected accounts.
- Restart behaviour under load (worker lease recovery, outbox
  redelivery) is designed-for and unit-tested, not yet load-proven.
