-- Developer Platform (0060) tenant isolation: API keys, outbound
-- webhook subscriptions/deliveries, narrow SECURITY DEFINER resolver.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'developer.api_keys', 'developer.webhook_subscriptions',
    'developer.webhook_deliveries'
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
  FOREACH target IN ARRAY ARRAY[
    'developer.resolve_api_key(text)',
    'developer.materialize_webhook_deliveries(integer)',
    'developer.claim_webhook_deliveries(text,integer,integer)'
  ] LOOP
    IF has_function_privilege('public', target, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', target;
    END IF;
    IF NOT has_function_privilege('platform_app', target, 'EXECUTE') THEN
      RAISE EXCEPTION 'Runtime role cannot execute %', target;
    END IF;
  END LOOP;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'developer-rls-a'
);

INSERT INTO developer.api_keys (
  id, tenant_id, name, prefix, key_salt, key_hash, scopes
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c61',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'RLS Probe Key', 'prn_live_rlsprobe22',
  repeat('a', 32), repeat('b', 64), ARRAY['orders.read']
);

INSERT INTO developer.webhook_subscriptions (
  id, tenant_id, name, url, event_types, secret_salt,
  secret_reference, secret_fingerprint
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c62',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'RLS Probe Webhook', 'https://example.test/hook',
  ARRAY['developer.rls_probe'], repeat('c', 32),
  'secret://developer/webhook-signing', repeat('d', 12)
);

-- Due tomorrow: never claimed by a worker during the integration run.
INSERT INTO developer.webhook_deliveries (
  id, tenant_id, subscription_id, event_id, event_type, payload, next_attempt_at
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c63',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c62',
  'aaaaaaaa-0000-0000-0000-000000000c69',
  'developer.rls_probe', '{}'::jsonb, now() + interval '1 day'
);

DO $$
BEGIN
  -- The prefix is the global pre-tenant lookup key.
  BEGIN
    INSERT INTO developer.api_keys (
      tenant_id, name, prefix, key_salt, key_hash, scopes
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Dupe prefix',
      'prn_live_rlsprobe22', repeat('e', 32), repeat('f', 64),
      ARRAY['orders.read']
    );
    RAISE EXCEPTION 'Duplicate API key prefix was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO developer.api_keys (
      tenant_id, name, prefix, key_salt, key_hash, scopes
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Bad prefix',
      'prn_test_rlsprobe22', repeat('e', 32), repeat('f', 64),
      ARRAY['orders.read']
    );
    RAISE EXCEPTION 'Malformed API key prefix was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO developer.webhook_subscriptions (
      tenant_id, name, url, event_types, secret_salt,
      secret_reference, secret_fingerprint
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Plain HTTP',
      'http://example.test/hook', ARRAY['developer.rls_probe'],
      repeat('c', 32), 'secret://developer/webhook-signing', repeat('d', 12)
    );
    RAISE EXCEPTION 'Non-HTTPS webhook URL was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE developer.webhook_subscriptions SET status = 'disabled'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c62';
    RAISE EXCEPTION 'Disabled subscription without reason was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- One delivery per subscription per canonical event.
  BEGIN
    INSERT INTO developer.webhook_deliveries (
      tenant_id, subscription_id, event_id, event_type, payload
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c62',
      'aaaaaaaa-0000-0000-0000-000000000c69',
      'developer.rls_probe', '{}'::jsonb
    );
    RAISE EXCEPTION 'Duplicate delivery for one event was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE developer.webhook_deliveries SET status = 'delivered'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c63';
    RAISE EXCEPTION 'Delivered without delivered_at was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM developer.api_keys
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c61';
    RAISE EXCEPTION 'API key was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'API key was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM developer.webhook_deliveries
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c63';
    RAISE EXCEPTION 'Webhook delivery log was deletable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Webhook delivery log was deletable' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'developer-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
DECLARE resolved_tenant uuid;
BEGIN
  SELECT count(*) INTO visible_count FROM developer.api_keys
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c61';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A API key'; END IF;

  SELECT count(*) INTO visible_count FROM developer.webhook_subscriptions
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c62';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A webhook subscription'; END IF;

  SELECT count(*) INTO visible_count FROM developer.webhook_deliveries
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c63';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A webhook delivery'; END IF;

  UPDATE developer.api_keys SET revoked_at = now()
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c61';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B revoked Tenant A API key'; END IF;

  UPDATE developer.webhook_subscriptions
  SET status = 'disabled', disabled_reason = 'hijack'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c62';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B disabled Tenant A webhook subscription'; END IF;

  -- Tenant-qualified FK: B cannot queue deliveries on A's subscription.
  BEGIN
    INSERT INTO developer.webhook_deliveries (
      tenant_id, subscription_id, event_type, payload
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c62',
      'developer.rls_probe', '{}'::jsonb
    );
    RAISE EXCEPTION 'Cross-tenant webhook delivery was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant webhook delivery was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO developer.api_keys (
      tenant_id, name, prefix, key_salt, key_hash, scopes
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Forged key',
      'prn_live_forgedkey2', repeat('e', 32), repeat('f', 64),
      ARRAY['orders.read']
    );
    RAISE EXCEPTION 'Tenant B wrote an API key owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote an API key owned by Tenant A' THEN RAISE; END IF;
  END;

  -- The resolver is the one deliberate pre-tenant read: a presented
  -- prefix resolves to its owning tenant; an unknown prefix to nothing.
  SELECT tenant_id INTO resolved_tenant
  FROM developer.resolve_api_key('prn_live_rlsprobe22');
  IF resolved_tenant IS DISTINCT FROM 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid THEN
    RAISE EXCEPTION 'API key resolver returned the wrong tenant';
  END IF;

  SELECT count(*) INTO visible_count
  FROM developer.resolve_api_key('prn_live_unknown222');
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Unknown API key prefix resolved'; END IF;
END;
$$;
COMMIT;
