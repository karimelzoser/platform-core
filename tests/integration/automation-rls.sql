-- Automation Studio (0051) tenant isolation, immutable published
-- versions, append-only run-step evidence and revoked runtime DELETE.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'automation.automations', 'automation.versions',
    'automation.runs', 'automation.run_steps'
  ] LOOP
    IF to_regclass(target) IS NULL THEN
      RAISE EXCEPTION 'Missing table %', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.oid = target::regclass AND a.attname = 'tenant_id'
        AND a.attnotnull AND NOT a.attisdropped
    ) THEN
      RAISE EXCEPTION '% lacks NOT NULL tenant_id', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class
      WHERE oid = target::regclass AND relrowsecurity AND relforcerowsecurity
    ) THEN
      RAISE EXCEPTION '% lacks FORCE ROW LEVEL SECURITY', target;
    END IF;
    IF has_table_privilege('platform_app', target, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE %', target;
    END IF;
  END LOOP;
  IF has_function_privilege('public', 'automation.claim_due_runs(text,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute automation.claim_due_runs';
  END IF;
  IF NOT has_function_privilege('platform_app', 'automation.claim_due_runs(text,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Runtime role cannot execute automation.claim_due_runs';
  END IF;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'automation-rls-a'
);

INSERT INTO automation.automations (
  id, tenant_id, name, status, draft_definition, draft_trigger_event_type
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c01',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Automation RLS Probe', 'DRAFT', '{}'::jsonb, 'order.created'
);

INSERT INTO automation.versions (
  id, tenant_id, automation_id, version_number, definition,
  trigger_event_type, definition_hash
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c02',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c01',
  1, '{}'::jsonb, 'order.created', repeat('a', 64)
);

-- Terminal run state: never picked up by the due-run claim.
INSERT INTO automation.runs (
  id, tenant_id, automation_id, version_id, version_number,
  trigger_event_id, trigger_event_type, resource_type, resource_id,
  status, context, state, finished_at
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c03',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c01',
  'aaaaaaaa-0000-0000-0000-000000000c02',
  1, 'aaaaaaaa-0000-0000-0000-000000000c09', 'order.created',
  'order', 'rls-probe-order', 'COMPLETED', '{}'::jsonb, '{}'::jsonb, now()
);

INSERT INTO automation.run_steps (
  id, tenant_id, run_id, sequence, step_key, kind, outcome
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c04',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c03',
  1, 'probe-condition', 'condition', 'matched'
);

DO $$
BEGIN
  BEGIN
    INSERT INTO automation.automations (
      tenant_id, name, draft_definition, draft_trigger_event_type
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'Automation RLS Probe', '{}'::jsonb, 'order.created'
    );
    RAISE EXCEPTION 'Duplicate automation name was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO automation.automations (
      tenant_id, name, status, draft_definition, draft_trigger_event_type
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'Enabled without version', 'ENABLED', '{}'::jsonb, 'order.created'
    );
    RAISE EXCEPTION 'ENABLED without current version was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO automation.versions (
      tenant_id, automation_id, version_number, definition,
      trigger_event_type, definition_hash
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c01',
      1, '{}'::jsonb, 'order.created', repeat('b', 64)
    );
    RAISE EXCEPTION 'Duplicate automation version was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- One run per triggering event: duplicate delivery cannot re-run.
  BEGIN
    INSERT INTO automation.runs (
      tenant_id, automation_id, version_id, version_number,
      trigger_event_id, trigger_event_type, resource_type, resource_id,
      status, context, state, finished_at
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c01',
      'aaaaaaaa-0000-0000-0000-000000000c02',
      1, 'aaaaaaaa-0000-0000-0000-000000000c09', 'order.created',
      'order', 'rls-probe-order', 'COMPLETED', '{}'::jsonb, '{}'::jsonb, now()
    );
    RAISE EXCEPTION 'Duplicate run for one trigger event was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Published versions and step evidence are immutable/append-only.
  BEGIN
    UPDATE automation.versions SET definition = '{"mutated":true}'::jsonb
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c02';
    RAISE EXCEPTION 'Published automation version was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Published automation version was mutable' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM automation.run_steps
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c04';
    RAISE EXCEPTION 'Run step evidence was deletable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Run step evidence was deletable' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM automation.automations
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c01';
    RAISE EXCEPTION 'Automation was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Automation was deletable by runtime role' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'automation-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM automation.automations
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c01';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A automation'; END IF;

  SELECT count(*) INTO visible_count FROM automation.versions
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c02';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A automation version'; END IF;

  SELECT count(*) INTO visible_count FROM automation.runs
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c03';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A automation run'; END IF;

  SELECT count(*) INTO visible_count FROM automation.run_steps
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c04';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A run step'; END IF;

  UPDATE automation.automations SET name = 'Hijacked'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c01';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A automation'; END IF;

  UPDATE automation.runs SET status = 'FAILED'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c03';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A automation run'; END IF;

  -- Tenant-qualified FK: B cannot publish a version of A's automation.
  BEGIN
    INSERT INTO automation.versions (
      tenant_id, automation_id, version_number, definition,
      trigger_event_type, definition_hash
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c01',
      2, '{}'::jsonb, 'order.created', repeat('c', 64)
    );
    RAISE EXCEPTION 'Cross-tenant automation version was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant automation version was allowed' THEN RAISE; END IF;
  END;

  -- RLS WITH CHECK: B cannot write a row owned by A.
  BEGIN
    INSERT INTO automation.automations (
      tenant_id, name, draft_definition, draft_trigger_event_type
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'Forged tenant automation', '{}'::jsonb, 'order.created'
    );
    RAISE EXCEPTION 'Tenant B wrote an automation owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote an automation owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
