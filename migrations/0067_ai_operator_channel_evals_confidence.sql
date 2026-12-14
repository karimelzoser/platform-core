BEGIN;
-- AI operators increment 2: inbound channel wiring, eval gating, confidence.
--
-- 1. ai.operator_configs gains channel_trigger_enabled (opt-in per operator;
--    default false, so no tenant gets channel runs by upgrading) and
--    min_confidence (tenant may only raise the definition floor; enforced
--    by the API config validation, bounded here).
-- 2. ai.operator_runs gains confidence (gateway-reported 0..1, NULL when
--    unreported — missing counts as below threshold, never assumed
--    confident) plus the triggering conversation/message for channel runs.
-- 3. ai.operator_channel_triggers is the deduped intake ledger for
--    messaging.message.received events: one row per (tenant, message,
--    operator), claimed by the API operator processor. The worker JetStream
--    consumer writes it; duplicate delivery is a no-op.
-- 4. ai.operator_eval_results records per-operator golden-suite results;
--    the HIGH ai.operator.configure command refuses AUTO_WITHIN_POLICY
--    without a fresh passing result.
--
-- New tables are tenant-owned with FORCE RLS; the runtime role cannot
-- DELETE trigger or eval evidence.

ALTER TABLE ai.operator_configs
  ADD COLUMN channel_trigger_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN min_confidence numeric(4,3) NOT NULL DEFAULT 0.600
    CHECK (min_confidence BETWEEN 0 AND 1);

ALTER TABLE ai.operator_runs
  ADD COLUMN confidence numeric(4,3)
    CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  ADD COLUMN conversation_id uuid,
  ADD COLUMN trigger_message_id uuid;
CREATE INDEX ai_operator_runs_trigger_message_idx
  ON ai.operator_runs (tenant_id, trigger_message_id)
  WHERE trigger_message_id IS NOT NULL;

CREATE TABLE ai.operator_channel_triggers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  outbox_event_id uuid,
  state text NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'PROCESSING', 'COMPLETED', 'SKIPPED', 'FAILED', 'DEAD_LETTER')),
  run_id uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claimed_by text,
  claimed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Dedupe: one trigger per inbound message per operator, however many
  -- times JetStream redelivers the committed event.
  UNIQUE (tenant_id, message_id, operator_id)
);
CREATE INDEX ai_operator_channel_triggers_due_idx
  ON ai.operator_channel_triggers (state, next_attempt_at, created_at)
  WHERE state IN ('PENDING', 'FAILED', 'PROCESSING');
CREATE TRIGGER ai_operator_channel_triggers_touch_updated_at
  BEFORE UPDATE ON ai.operator_channel_triggers
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE ai.operator_eval_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  operator_version integer NOT NULL CHECK (operator_version >= 1),
  suite_version integer NOT NULL CHECK (suite_version >= 1),
  provider_label text NOT NULL CHECK (length(provider_label) BETWEEN 1 AND 120),
  provider_fake boolean NOT NULL DEFAULT true,
  total integer NOT NULL CHECK (total >= 1),
  passed integer NOT NULL CHECK (passed >= 0 AND passed <= total),
  score numeric(5,4) NOT NULL CHECK (score BETWEEN 0 AND 1),
  threshold numeric(5,4) NOT NULL CHECK (threshold BETWEEN 0 AND 1),
  gate_passed boolean NOT NULL,
  details jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(details) = 'array' AND length(details::text) <= 65536),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX ai_operator_eval_results_latest_idx
  ON ai.operator_eval_results (tenant_id, operator_id, created_at DESC);

ALTER TABLE ai.operator_channel_triggers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_channel_triggers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_channel_triggers
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE ai.operator_eval_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_eval_results FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_eval_results
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON ai.operator_channel_triggers TO platform_app;
GRANT SELECT, INSERT ON ai.operator_eval_results TO platform_app;
REVOKE DELETE, TRUNCATE ON ai.operator_channel_triggers, ai.operator_eval_results
  FROM platform_app;
REVOKE UPDATE ON ai.operator_eval_results FROM platform_app;

-- Controlled cross-tenant claiming for the trusted API operator processor
-- only, mirroring platform.claim_outbox_events (0005). Claims due PENDING /
-- retryable FAILED triggers and lease-expired PROCESSING ones; COMPLETED,
-- SKIPPED and DEAD_LETTER rows are never re-claimed.
CREATE OR REPLACE FUNCTION ai.claim_operator_channel_triggers(
    p_worker_id text,
    p_batch_size integer DEFAULT 10,
    p_lease_seconds integer DEFAULT 120
)
RETURNS SETOF ai.operator_channel_triggers
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai
AS $$
BEGIN
    IF length(trim(p_worker_id)) = 0 OR p_batch_size NOT BETWEEN 1 AND 100
       OR p_lease_seconds NOT BETWEEN 10 AND 900 THEN
        RAISE EXCEPTION 'invalid operator channel trigger claim parameters';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT trigger_row.id
        FROM ai.operator_channel_triggers AS trigger_row
        WHERE (
            trigger_row.state IN ('PENDING', 'FAILED')
            AND trigger_row.next_attempt_at <= now()
          ) OR (
            trigger_row.state = 'PROCESSING'
            AND trigger_row.claimed_at < now() - make_interval(secs => p_lease_seconds)
          )
        ORDER BY trigger_row.created_at, trigger_row.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_batch_size
    )
    UPDATE ai.operator_channel_triggers AS trigger_row
    SET state = 'PROCESSING', claimed_by = p_worker_id, claimed_at = now(),
        attempts = trigger_row.attempts + 1
    FROM candidates
    WHERE trigger_row.id = candidates.id
    RETURNING trigger_row.*;
END;
$$;

REVOKE ALL ON FUNCTION ai.claim_operator_channel_triggers(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.claim_operator_channel_triggers(text, integer, integer)
  TO platform_app;

COMMIT;
