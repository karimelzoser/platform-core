-- Custom Data (0057) tenant isolation, typed-value validation trigger,
-- declared-unique enforcement and revoked runtime DELETE on definitions.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'custom_data.object_types', 'custom_data.fields',
    'custom_data.records', 'custom_data.record_values'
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
  END LOOP;
  FOREACH target IN ARRAY ARRAY[
    'custom_data.object_types', 'custom_data.fields', 'custom_data.records'
  ] LOOP
    IF has_table_privilege('platform_app', target, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE %', target;
    END IF;
  END LOOP;
  IF NOT has_table_privilege('platform_app', 'custom_data.record_values', 'DELETE') THEN
    RAISE EXCEPTION 'platform_app must DELETE custom_data.record_values on clear';
  END IF;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'custom-data-rls-a'
);

INSERT INTO custom_data.object_types (id, tenant_id, key, name)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c41',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls_probe_type', 'RLS Probe Type'
);

INSERT INTO custom_data.fields (
  id, tenant_id, object_type_id, key, label, field_type, required, is_unique, position
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c42',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c41',
  'code', 'Code', 'text', true, true, 0
);

INSERT INTO custom_data.fields (
  id, tenant_id, object_type_id, key, label, field_type, relation_target, position
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c46',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c41',
  'conversation', 'Conversation', 'relation', 'conversation', 1
);

INSERT INTO custom_data.records (id, tenant_id, object_type_id)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000c44',
   'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'aaaaaaaa-0000-0000-0000-000000000c41'),
  ('aaaaaaaa-0000-0000-0000-000000000c45',
   'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'aaaaaaaa-0000-0000-0000-000000000c41');

INSERT INTO custom_data.record_values (
  tenant_id, object_type_id, record_id, field_id, value_text, unique_key
) VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c41',
  'aaaaaaaa-0000-0000-0000-000000000c44',
  'aaaaaaaa-0000-0000-0000-000000000c42',
  'RLS-1', 'RLS-1'
);

-- Tenant-qualified relation to the fixture conversation of Tenant A.
INSERT INTO custom_data.record_values (
  tenant_id, object_type_id, record_id, field_id, value_conversation_id
) VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c41',
  'aaaaaaaa-0000-0000-0000-000000000c44',
  'aaaaaaaa-0000-0000-0000-000000000c46',
  'aaaaaaaa-0000-0000-0000-000000000101'
);

DO $$
BEGIN
  BEGIN
    INSERT INTO custom_data.object_types (tenant_id, key, name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'rls_probe_type', 'Dupe');
    RAISE EXCEPTION 'Duplicate object type key was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO custom_data.fields (
      tenant_id, object_type_id, key, label, field_type, position
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'code', 'Code again', 'text', 9
    );
    RAISE EXCEPTION 'Field key reuse was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO custom_data.fields (
      tenant_id, object_type_id, key, label, field_type, position
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'choice', 'Choice', 'select', 9
    );
    RAISE EXCEPTION 'Select field without options was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- Declared uniqueness is a database guarantee, not app validation.
  BEGIN
    INSERT INTO custom_data.record_values (
      tenant_id, object_type_id, record_id, field_id, value_text, unique_key
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'aaaaaaaa-0000-0000-0000-000000000c45',
      'aaaaaaaa-0000-0000-0000-000000000c42',
      'RLS-1', 'RLS-1'
    );
    RAISE EXCEPTION 'Duplicate unique field value was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Validation trigger: wrong typed column for the field definition.
  BEGIN
    INSERT INTO custom_data.record_values (
      tenant_id, object_type_id, record_id, field_id, value_number, unique_key
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'aaaaaaaa-0000-0000-0000-000000000c45',
      'aaaaaaaa-0000-0000-0000-000000000c42',
      42, '42'
    );
    RAISE EXCEPTION 'Number value in text field was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Number value in text field was allowed' THEN RAISE; END IF;
  END;

  -- Validation trigger: unique field must carry its canonical key.
  BEGIN
    INSERT INTO custom_data.record_values (
      tenant_id, object_type_id, record_id, field_id, value_text
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'aaaaaaaa-0000-0000-0000-000000000c45',
      'aaaaaaaa-0000-0000-0000-000000000c42',
      'RLS-2'
    );
    RAISE EXCEPTION 'Unique value without unique_key was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Unique value without unique_key was allowed' THEN RAISE; END IF;
  END;

  -- Deprecated fields reject new values.
  INSERT INTO custom_data.fields (
    id, tenant_id, object_type_id, key, label, field_type, position,
    status, deprecated_at
  ) VALUES (
    'aaaaaaaa-0000-0000-0000-000000000c47',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'aaaaaaaa-0000-0000-0000-000000000c41',
    'legacy', 'Legacy', 'text', 2, 'deprecated', now()
  );
  BEGIN
    INSERT INTO custom_data.record_values (
      tenant_id, object_type_id, record_id, field_id, value_text
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'aaaaaaaa-0000-0000-0000-000000000c44',
      'aaaaaaaa-0000-0000-0000-000000000c47',
      'late'
    );
    RAISE EXCEPTION 'Value for deprecated field was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Value for deprecated field was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM custom_data.object_types
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c41';
    RAISE EXCEPTION 'Object type was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Object type was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM custom_data.records
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c44';
    RAISE EXCEPTION 'Record header was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Record header was deletable by runtime role' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'custom-data-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM custom_data.object_types
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c41';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A object type'; END IF;

  SELECT count(*) INTO visible_count FROM custom_data.fields
  WHERE object_type_id = 'aaaaaaaa-0000-0000-0000-000000000c41';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A fields'; END IF;

  SELECT count(*) INTO visible_count FROM custom_data.records
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c44';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A record'; END IF;

  SELECT count(*) INTO visible_count FROM custom_data.record_values
  WHERE record_id = 'aaaaaaaa-0000-0000-0000-000000000c44';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A record values'; END IF;

  UPDATE custom_data.object_types SET name = 'Hijacked'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c41';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A object type'; END IF;

  DELETE FROM custom_data.record_values
  WHERE record_id = 'aaaaaaaa-0000-0000-0000-000000000c44';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B deleted Tenant A record values'; END IF;

  -- Tenant-qualified FK: B cannot add fields to A's type.
  BEGIN
    INSERT INTO custom_data.fields (
      tenant_id, object_type_id, key, label, field_type, position
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c41',
      'forged', 'Forged', 'text', 0
    );
    RAISE EXCEPTION 'Cross-tenant field was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant field was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO custom_data.object_types (tenant_id, key, name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'forged_type', 'Forged');
    RAISE EXCEPTION 'Tenant B wrote an object type owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote an object type owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
