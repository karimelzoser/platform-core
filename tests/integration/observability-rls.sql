-- Queue item 20: the queue snapshot is an aggregate-only SECURITY
-- DEFINER read for the runtime role; PUBLIC must not execute it, and
-- the outbox trace_id column exists with its format check.
DO $$
DECLARE
  snapshot record;
BEGIN
  IF has_function_privilege('public', 'platform.observability_queue_snapshot()', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute observability_queue_snapshot';
  END IF;
  IF NOT has_function_privilege(current_user, 'platform.observability_queue_snapshot()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Runtime role cannot execute observability_queue_snapshot';
  END IF;
  SELECT * INTO snapshot FROM platform.observability_queue_snapshot();
  IF snapshot.outbox_unpublished < 0
     OR snapshot.automation_due < 0
     OR snapshot.webhook_deliveries_pending < 0
     OR snapshot.stuck_open_dead_letters < 0 THEN
    RAISE EXCEPTION 'Queue snapshot returned negative counts';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'platform' AND table_name = 'outbox_events'
      AND column_name = 'trace_id'
  ) THEN
    RAISE EXCEPTION 'platform.outbox_events.trace_id is missing';
  END IF;
END;
$$;
