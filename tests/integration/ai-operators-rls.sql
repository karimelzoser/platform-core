-- AI operators (0056) tenant isolation: configs, narrowed tool/knowledge
-- scope, tenant kill switch and run evidence. No config row means OFF.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'ai.operator_configs', 'ai.operator_tool_grants',
    'ai.operator_knowledge_collections', 'ai.operator_tenant_controls',
    'ai.operator_runs', 'ai.operator_channel_triggers',
    'ai.operator_eval_results'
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
    'ai.operator_configs', 'ai.operator_tenant_controls', 'ai.operator_runs',
    'ai.operator_channel_triggers', 'ai.operator_eval_results'
  ] LOOP
    IF has_table_privilege('platform_app', target, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE %', target;
    END IF;
  END LOOP;
  -- Scope rows are replaced inside the configure command transaction.
  FOREACH target IN ARRAY ARRAY[
    'ai.operator_tool_grants', 'ai.operator_knowledge_collections'
  ] LOOP
    IF NOT has_table_privilege('platform_app', target, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must DELETE % on reconfigure', target;
    END IF;
  END LOOP;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'ai-operators-rls-a'
);

INSERT INTO ai.operator_configs (
  id, tenant_id, operator_id, mode, daily_run_cap, hourly_run_cap,
  daily_cost_cap_minor, cap_currency, max_proposals_per_run, max_output_tokens
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c31',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator', 'OFF', 10, 5, 0, 'EGP', 1, 256
);

INSERT INTO ai.operator_tool_grants (id, tenant_id, operator_id, tool_id, tool_version)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c32',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator', 'orders.cancel', 1
);

INSERT INTO knowledge.collections (id, tenant_id, name, access_scope, scope_rank)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c34',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Operator RLS Probe Collection', 'members', 1
);

INSERT INTO ai.operator_knowledge_collections (tenant_id, operator_id, collection_id)
VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator',
  'aaaaaaaa-0000-0000-0000-000000000c34'
);

INSERT INTO ai.operator_tenant_controls (tenant_id, kill_switch)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false);

INSERT INTO ai.operator_runs (
  id, tenant_id, operator_id, mode, status, input_hash, correlation_id
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c33',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator', 'OFF', 'blocked', repeat('a', 64), 'rls-probe-run'
);

INSERT INTO ai.operator_channel_triggers (
  id, tenant_id, operator_id, conversation_id, message_id
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c35',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator',
  'aaaaaaaa-0000-0000-0000-000000000c36',
  'aaaaaaaa-0000-0000-0000-000000000c37'
);

INSERT INTO ai.operator_eval_results (
  id, tenant_id, operator_id, operator_version, suite_version,
  provider_label, total, passed, score, threshold, gate_passed
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c38',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'rls-probe-operator', 1, 1, 'recorded-fixtures', 15, 15, 1, 0.9, true
);

DO $$
BEGIN
  BEGIN
    INSERT INTO ai.operator_configs (
      tenant_id, operator_id, daily_run_cap, hourly_run_cap,
      daily_cost_cap_minor, cap_currency, max_proposals_per_run, max_output_tokens
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'rls-probe-operator', 10, 5, 0, 'EGP', 1, 256
    );
    RAISE EXCEPTION 'Duplicate operator config was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO ai.operator_channel_triggers (
      tenant_id, operator_id, conversation_id, message_id
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'rls-probe-operator',
      'aaaaaaaa-0000-0000-0000-000000000c36',
      'aaaaaaaa-0000-0000-0000-000000000c37'
    );
    RAISE EXCEPTION 'Duplicate channel trigger was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO ai.operator_tool_grants (tenant_id, operator_id, tool_id, tool_version)
    VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'rls-probe-operator', 'orders.cancel', 1
    );
    RAISE EXCEPTION 'Duplicate operator tool grant was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE ai.operator_configs SET mode = 'UNBOUNDED'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c31';
    RAISE EXCEPTION 'Unknown operator mode was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM ai.operator_configs
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c31';
    RAISE EXCEPTION 'Operator config was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Operator config was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM ai.operator_runs
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c33';
    RAISE EXCEPTION 'Operator run evidence was deletable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Operator run evidence was deletable' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM ai.operator_tenant_controls
    WHERE tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    RAISE EXCEPTION 'Tenant kill switch was deletable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant kill switch was deletable' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'ai-operators-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM ai.operator_configs
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c31';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A operator config'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_tool_grants
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c32';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A operator tool grant'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_knowledge_collections
  WHERE collection_id = 'aaaaaaaa-0000-0000-0000-000000000c34';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A operator knowledge scope'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_tenant_controls
  WHERE tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A kill switch'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_runs
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c33';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A operator run'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_channel_triggers
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c35';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A channel trigger'; END IF;

  SELECT count(*) INTO visible_count FROM ai.operator_eval_results
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c38';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A eval result'; END IF;

  UPDATE ai.operator_configs SET mode = 'AUTO_WITHIN_POLICY'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c31';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A operator config'; END IF;

  UPDATE ai.operator_tenant_controls SET kill_switch = true
  WHERE tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B flipped Tenant A kill switch'; END IF;

  DELETE FROM ai.operator_tool_grants
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c32';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B deleted Tenant A operator tool grant'; END IF;

  -- Tenant-qualified FK: B has no such operator config to narrow.
  BEGIN
    INSERT INTO ai.operator_tool_grants (tenant_id, operator_id, tool_id, tool_version)
    VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'rls-probe-operator', 'orders.cancel', 1
    );
    RAISE EXCEPTION 'Cross-tenant operator tool grant was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant operator tool grant was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO ai.operator_configs (
      tenant_id, operator_id, daily_run_cap, hourly_run_cap,
      daily_cost_cap_minor, cap_currency, max_proposals_per_run, max_output_tokens
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'forged-operator', 10, 5, 0, 'EGP', 1, 256
    );
    RAISE EXCEPTION 'Tenant B wrote an operator config owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote an operator config owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
