-- AI typed tools (0054) tenant isolation for tool grants: exact-version
-- grants are tenant data, fail closed, and cannot be deleted at runtime.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['ai.tool_grants'] LOOP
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
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'ai-tools-rls-a'
);

-- Disabled grant: proves storage without enabling any tool.
INSERT INTO ai.tool_grants (id, tenant_id, tool_id, tool_version, enabled)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c11',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'orders.cancel', 1, false
);

DO $$
BEGIN
  BEGIN
    INSERT INTO ai.tool_grants (tenant_id, tool_id, tool_version)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'orders.cancel', 1);
    RAISE EXCEPTION 'Duplicate tool grant was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO ai.tool_grants (tenant_id, tool_id, tool_version)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Orders.Cancel', 1);
    RAISE EXCEPTION 'Malformed tool id was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM ai.tool_grants
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c11';
    RAISE EXCEPTION 'Tool grant was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tool grant was deletable by runtime role' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'ai-tools-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM ai.tool_grants
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c11';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A tool grant'; END IF;

  UPDATE ai.tool_grants SET enabled = true
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c11';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B enabled Tenant A tool grant'; END IF;

  -- RLS WITH CHECK: B cannot grant a tool inside A's tenant.
  BEGIN
    INSERT INTO ai.tool_grants (tenant_id, tool_id, tool_version, enabled)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'orders.cancel', 2, true);
    RAISE EXCEPTION 'Tenant B wrote a tool grant owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote a tool grant owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;

-- Uniqueness is tenant-scoped: B may hold its own (disabled) grant for
-- the same tool version.
INSERT INTO ai.tool_grants (tenant_id, tool_id, tool_version, enabled)
VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'orders.cancel', 1, false);
COMMIT;
