-- Observability operations foundation (queue item 20).
--
-- 1. platform.outbox_events.trace_id: the W3C trace id resolved at the
--    API edge rides the command context into the outbox row, so the
--    worker envelope and NATS header carry the same id. Nullable:
--    rows written by paths without a trace context derive the id from
--    correlation_id at publish time (see deriveTraceId in contracts).
-- 2. platform.observability_queue_snapshot(): one aggregate read for
--    /metrics queue-depth gauges. SECURITY DEFINER because ordinary RLS
--    context cannot scan every tenant's queues (same pattern as the
--    outbox claim, 0005); it returns counts and ages only — no tenant
--    ids, no payloads, nothing identifying — and is executable only by
--    the runtime role. The /metrics endpoints themselves are
--    token/loopback protected in the applications.

BEGIN;

ALTER TABLE platform.outbox_events
  ADD COLUMN IF NOT EXISTS trace_id text
  CHECK (trace_id IS NULL OR trace_id ~ '^[0-9a-f]{32}$');

CREATE OR REPLACE FUNCTION platform.observability_queue_snapshot()
RETURNS TABLE (
  outbox_unpublished bigint,
  outbox_failed bigint,
  outbox_oldest_unpublished_age_seconds double precision,
  automation_due bigint,
  webhook_deliveries_pending bigint,
  webhook_deliveries_dead bigint,
  developer_webhook_deliveries_pending bigint,
  developer_webhook_deliveries_dead bigint,
  stuck_open_dead_letters bigint,
  stuck_oldest_dead_letter_age_seconds double precision,
  stuck_provider_actions bigint,
  stuck_dead_letter_provider_actions bigint
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, platform, automation, integrations, developer
AS $$
  SELECT
    (SELECT count(*) FROM platform.outbox_events WHERE status = 'PENDING'),
    (SELECT count(*) FROM platform.outbox_events WHERE status = 'FAILED'),
    COALESCE((SELECT extract(epoch FROM now() - min(occurred_at))
              FROM platform.outbox_events WHERE status = 'PENDING'), 0),
    (SELECT count(*) FROM automation.runs
      WHERE status IN ('RUNNING', 'WAITING', 'WAITING_APPROVAL')
        AND (next_step_at IS NULL OR next_step_at <= now())),
    (SELECT count(*) FROM integrations.webhook_deliveries
      WHERE state IN ('RECEIVED', 'FAILED')),
    (SELECT count(*) FROM integrations.webhook_deliveries WHERE state = 'DEAD_LETTER'),
    (SELECT count(*) FROM developer.webhook_deliveries WHERE status = 'pending'),
    (SELECT count(*) FROM developer.webhook_deliveries WHERE status = 'dead'),
    (SELECT count(*) FROM platform.dead_letters WHERE status IN ('OPEN', 'RETRYING')),
    COALESCE((SELECT extract(epoch FROM now() - min(first_failed_at))
              FROM platform.dead_letters WHERE status IN ('OPEN', 'RETRYING')), 0),
    (SELECT count(*) FROM integrations.provider_actions
      WHERE state = 'RUNNING' AND claimed_at < now() - interval '15 minutes'),
    (SELECT count(*) FROM integrations.provider_actions WHERE state = 'DEAD_LETTER');
$$;

REVOKE ALL ON FUNCTION platform.observability_queue_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.observability_queue_snapshot() TO platform_app;

COMMIT;
