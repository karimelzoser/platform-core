-- Data Governance (0061) tenant isolation: retention floors, export
-- payload expiry shape, erasure/purge evidence, revoked runtime DELETE.
-- Runs as platform_app after fixtures. The purge function is asserted
-- for privileges only; it is never called here.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'governance.retention_policies', 'governance.export_jobs',
    'governance.erasure_records', 'governance.purge_runs'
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
  -- Erasure and purge records are insert-only evidence.
  FOREACH target IN ARRAY ARRAY['governance.erasure_records', 'governance.purge_runs'] LOOP
    IF has_table_privilege('platform_app', target, 'UPDATE') THEN
      RAISE EXCEPTION 'platform_app must not UPDATE %', target;
    END IF;
  END LOOP;
  IF has_function_privilege('public', 'governance.purge_retention_batch(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute governance.purge_retention_batch';
  END IF;
  IF NOT has_function_privilege('platform_app', 'governance.purge_retention_batch(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Runtime role cannot execute governance.purge_retention_batch';
  END IF;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'governance-rls-a'
);

INSERT INTO crm.customers (id, tenant_id, display_name)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c71',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Governance RLS A'
)
ON CONFLICT (id) DO NOTHING;

-- Disabled policy: nothing is purged by default.
INSERT INTO governance.retention_policies (
  id, tenant_id, data_class, enabled, retain_days
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c72',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'messages', false, 90
);

INSERT INTO governance.export_jobs (
  id, tenant_id, customer_id, status, payload, expires_at
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c73',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c71',
  'ready', '{"probe":true}'::jsonb, now() + interval '1 day'
);

INSERT INTO governance.erasure_records (id, tenant_id, customer_id, counts)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c74',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c71',
  '{"messages":0}'::jsonb
);

INSERT INTO governance.purge_runs (id, tenant_id, data_class, cutoff_at, deleted_count)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c75',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'messages', now(), 0
);

DO $$
BEGIN
  BEGIN
    INSERT INTO governance.retention_policies (tenant_id, data_class)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'messages');
    RAISE EXCEPTION 'Duplicate retention policy was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Floors hold in SQL even if application validation is bypassed.
  BEGIN
    INSERT INTO governance.retention_policies (
      tenant_id, data_class, enabled, retain_days
    ) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'audit', true, 30);
    RAISE EXCEPTION 'Retention policy below the audit floor was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO governance.retention_policies (
      tenant_id, data_class, enabled, retain_days
    ) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'usage', true, NULL);
    RAISE EXCEPTION 'Enabled retention policy without retain_days was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO governance.erasure_records (tenant_id, customer_id)
    VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c71'
    );
    RAISE EXCEPTION 'Second erasure record for one customer was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Expiry must null the payload; an expired export serves nothing.
  BEGIN
    UPDATE governance.export_jobs SET status = 'expired'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c73';
    RAISE EXCEPTION 'Expired export kept its payload';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE governance.erasure_records SET counts = '{"messages":99}'::jsonb
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c74';
    RAISE EXCEPTION 'Erasure evidence was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Erasure evidence was mutable' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM governance.export_jobs
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c73';
    RAISE EXCEPTION 'Export job was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Export job was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM governance.retention_policies
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c72';
    RAISE EXCEPTION 'Retention policy was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Retention policy was deletable by runtime role' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'governance-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM governance.retention_policies
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c72';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A retention policy'; END IF;

  SELECT count(*) INTO visible_count FROM governance.export_jobs
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c73';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A export job'; END IF;

  SELECT count(*) INTO visible_count FROM governance.erasure_records
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c74';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A erasure record'; END IF;

  SELECT count(*) INTO visible_count FROM governance.purge_runs
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c75';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A purge run'; END IF;

  UPDATE governance.retention_policies SET enabled = true
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c72';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B enabled Tenant A retention policy'; END IF;

  UPDATE governance.export_jobs SET download_count = 99
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c73';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A export job'; END IF;

  -- Tenant-qualified FK: B cannot export A's customer.
  BEGIN
    INSERT INTO governance.export_jobs (
      tenant_id, customer_id, status, payload, expires_at
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c71',
      'ready', '{}'::jsonb, now() + interval '1 day'
    );
    RAISE EXCEPTION 'Cross-tenant export job was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant export job was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO governance.retention_policies (tenant_id, data_class)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'exports');
    RAISE EXCEPTION 'Tenant B wrote a retention policy owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote a retention policy owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
