-- Configuration compiler tenant isolation, bundle identity immutability,
-- one-applied-bundle and append-only apply evidence.

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'configuration-rls-a'
);

INSERT INTO configuration.blueprints (
  id, tenant_id, name, version, status, items, items_digest
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000971',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Configuration RLS Blueprint', 1, 'APPROVED',
  '[{"kind":"organization_profile","name":"A","locale":"en","timezone":"Africa/Cairo","profileOwnerMembershipId":null}]'::jsonb,
  repeat('a', 64)
);

INSERT INTO configuration.bundles (
  id, tenant_id, name, version, status, source_blueprint_id,
  source_blueprint_version, compiler_version, items, compiled_plan, plan_digest
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000972',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Configuration RLS Bundle', 9001, 'VALIDATED',
  'aaaaaaaa-0000-0000-0000-000000000971', 1, 1,
  '[{"kind":"organization_profile","name":"A","locale":"en","timezone":"Africa/Cairo","profileOwnerMembershipId":null}]'::jsonb,
  '[]'::jsonb,
  repeat('b', 64)
);

INSERT INTO configuration.apply_attempts (id, tenant_id, bundle_id, outcome, steps)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000973',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000972',
  'FAILED', '[]'::jsonb
);

DO $$
BEGIN
  -- Bundle identity is frozen: a changed plan is a new version.
  BEGIN
    UPDATE configuration.bundles SET plan_digest = repeat('c', 64)
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000972';
    RAISE EXCEPTION 'Bundle plan digest was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Bundle plan digest was mutable' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE configuration.blueprints SET items = '[]'::jsonb
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000971';
    RAISE EXCEPTION 'Blueprint items were mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Blueprint items were mutable' THEN RAISE; END IF;
  END;

  -- Apply evidence is append-only.
  BEGIN
    UPDATE configuration.apply_attempts SET outcome = 'APPLIED'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000973';
    RAISE EXCEPTION 'Apply evidence was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Apply evidence was mutable' THEN RAISE; END IF;
  END;

  -- At most one APPLIED bundle per tenant.
  UPDATE configuration.bundles SET status = 'APPLIED', applied_at = now()
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000972';
  BEGIN
    INSERT INTO configuration.bundles (
      tenant_id, name, version, status, compiler_version, items,
      compiled_plan, plan_digest, applied_at
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'Second applied bundle', 9002, 'APPLIED', 1,
      '[]'::jsonb, '[]'::jsonb, repeat('e', 64), now()
    );
    RAISE EXCEPTION 'Second APPLIED bundle was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
  UPDATE configuration.bundles SET status = 'VALIDATED', applied_at = NULL
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000972';

  -- Status may move; applied_at must move with APPLIED/SUPERSEDED.
  BEGIN
    UPDATE configuration.bundles SET status = 'APPLIED'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000972';
    RAISE EXCEPTION 'APPLIED without applied_at was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'configuration-rls-b'
);

DO $$
DECLARE visible_count integer;
BEGIN
  SELECT count(*) INTO visible_count FROM configuration.bundles
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000972';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A bundle'; END IF;

  SELECT count(*) INTO visible_count FROM configuration.blueprints
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000971';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A blueprint'; END IF;

  SELECT count(*) INTO visible_count FROM configuration.apply_attempts
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000973';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A apply evidence'; END IF;

  -- Tenant-qualified FK: B cannot attach a bundle to A's blueprint.
  BEGIN
    INSERT INTO configuration.bundles (
      tenant_id, name, version, status, source_blueprint_id,
      source_blueprint_version, compiler_version, items, compiled_plan, plan_digest
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'Cross-tenant bundle', 9001, 'VALIDATED',
      'aaaaaaaa-0000-0000-0000-000000000971', 1, 1,
      '[]'::jsonb, '[]'::jsonb, repeat('d', 64)
    );
    RAISE EXCEPTION 'Cross-tenant blueprint reference was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant blueprint reference was allowed' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
