-- Billing (0059) tenant isolation: one subscription per tenant, one
-- live invoice per period, immutable lines, revoked runtime DELETE.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'billing.subscriptions', 'billing.invoice_sequences',
    'billing.invoices', 'billing.invoice_lines'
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
  IF has_table_privilege('platform_app', 'billing.invoice_lines', 'UPDATE') THEN
    RAISE EXCEPTION 'platform_app must not UPDATE billing.invoice_lines';
  END IF;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'billing-rls-a'
);

INSERT INTO billing.subscriptions (
  id, tenant_id, plan_key, plan_version, catalog_version, status,
  period_start, period_end
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c51',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'starter', 1, 1, 'trial',
  '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'
);

INSERT INTO billing.invoice_sequences (tenant_id, next_number)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2);

INSERT INTO billing.invoices (
  id, tenant_id, subscription_id, invoice_number, status, plan_key,
  plan_version, catalog_version, currency, period_start, period_end, total_minor
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c52',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c51',
  'INV-000001', 'draft', 'starter', 1, 1, 'EGP',
  '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 1000
);

INSERT INTO billing.invoice_lines (
  id, tenant_id, invoice_id, kind, description, quantity,
  unit_price_minor, amount_minor, currency, position
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c53',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c52',
  'plan_fee', 'RLS probe plan fee', 1, 1000, 1000, 'EGP', 0
);

DO $$
BEGIN
  BEGIN
    INSERT INTO billing.subscriptions (
      tenant_id, plan_key, plan_version, catalog_version, period_start, period_end
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'growth', 1, 1,
      '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'
    );
    RAISE EXCEPTION 'Second subscription for one tenant was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO billing.invoices (
      tenant_id, subscription_id, invoice_number, plan_key, plan_version,
      catalog_version, currency, period_start, period_end, total_minor
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c51',
      'INV-000001', 'starter', 1, 1, 'EGP',
      '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z', 1000
    );
    RAISE EXCEPTION 'Duplicate invoice number was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- One live invoice per period, whatever its number.
  BEGIN
    INSERT INTO billing.invoices (
      tenant_id, subscription_id, invoice_number, plan_key, plan_version,
      catalog_version, currency, period_start, period_end, total_minor
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c51',
      'INV-000002', 'starter', 1, 1, 'EGP',
      '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 1000
    );
    RAISE EXCEPTION 'Second live invoice for one period was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO billing.invoice_lines (
      tenant_id, invoice_id, kind, description, quantity,
      unit_price_minor, amount_minor, currency, position
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c52',
      'overage', 'Overage without meter', 1, 1, 1, 'EGP', 1
    );
    RAISE EXCEPTION 'Overage line without meter_key was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE billing.invoice_lines SET amount_minor = 0
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c53';
    RAISE EXCEPTION 'Invoice line was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Invoice line was mutable' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM billing.invoices
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c52';
    RAISE EXCEPTION 'Invoice was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Invoice was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM billing.subscriptions
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c51';
    RAISE EXCEPTION 'Subscription was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Subscription was deletable by runtime role' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'billing-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM billing.subscriptions
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c51';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A subscription'; END IF;

  SELECT count(*) INTO visible_count FROM billing.invoice_sequences
  WHERE tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A invoice sequence'; END IF;

  SELECT count(*) INTO visible_count FROM billing.invoices
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c52';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A invoice'; END IF;

  SELECT count(*) INTO visible_count FROM billing.invoice_lines
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c53';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A invoice line'; END IF;

  UPDATE billing.subscriptions SET plan_key = 'growth'
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c51';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A subscription'; END IF;

  UPDATE billing.invoices SET status = 'void', voided_at = now()
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c52';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B voided Tenant A invoice'; END IF;

  -- Tenant-qualified FK: B cannot invoice against A's subscription.
  BEGIN
    INSERT INTO billing.invoices (
      tenant_id, subscription_id, invoice_number, plan_key, plan_version,
      catalog_version, currency, period_start, period_end, total_minor
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c51',
      'INV-000001', 'starter', 1, 1, 'EGP',
      '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 1000
    );
    RAISE EXCEPTION 'Cross-tenant invoice was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant invoice was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO billing.subscriptions (
      tenant_id, plan_key, plan_version, catalog_version, period_start, period_end
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'growth', 1, 1,
      '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'
    );
    RAISE EXCEPTION 'Tenant B wrote a subscription owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote a subscription owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
