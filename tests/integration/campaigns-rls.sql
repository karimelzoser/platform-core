-- Campaigns tenant isolation, frozen-snapshot immutability and append-only
-- evidence. Runs as platform_app after fixtures.

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'campaigns-rls-a'
);

INSERT INTO crm.customers (id, tenant_id, display_name)
VALUES ('aaaaaaaa-0000-0000-0000-000000000961', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Campaigns RLS A')
ON CONFLICT (id) DO NOTHING;

INSERT INTO campaigns.audiences (id, tenant_id, name, created_by_user_id)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000962',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Campaigns RLS Audience A',
  '11111111-1111-1111-1111-111111111111'
);
INSERT INTO campaigns.audience_members (tenant_id, audience_id, customer_id)
VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000962',
  'aaaaaaaa-0000-0000-0000-000000000961'
);
INSERT INTO campaigns.campaigns (
  id, tenant_id, audience_id, name, channel, message_body, status, scheduled_at, created_by_user_id
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000963',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000962',
  'Campaigns RLS Campaign A', 'EMAIL', 'RLS fixture message', 'SCHEDULED', now(),
  '11111111-1111-1111-1111-111111111111'
);
INSERT INTO campaigns.runs (
  id, tenant_id, campaign_id, sequence, status, scheduled_at,
  audience_snapshot_hash, total_recipients, eligible_recipients,
  suppressed_recipients, temporal_workflow_id
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000964',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000963',
  1, 'SCHEDULED', now(), repeat('a', 64), 1, 1, 0,
  'campaigns:rls-a:run-1'
);
INSERT INTO campaigns.recipients (
  id, tenant_id, run_id, campaign_id, customer_id, channel, recipient_key,
  consent_status_snapshot, status
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000965',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000964',
  'aaaaaaaa-0000-0000-0000-000000000963',
  'aaaaaaaa-0000-0000-0000-000000000961',
  'EMAIL', repeat('b', 64), 'OPTED_IN', 'PENDING'
);
INSERT INTO campaigns.timeline (tenant_id, campaign_id, run_id, event_type, actor_type, actor_id, data)
VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000963',
  'aaaaaaaa-0000-0000-0000-000000000964',
  'campaigns.scheduled', 'USER', '11111111-1111-1111-1111-111111111111', '{}'::jsonb
);

DO $$
BEGIN
  BEGIN
    UPDATE campaigns.recipients
    SET consent_status_snapshot = 'OPTED_OUT'
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000965';
    RAISE EXCEPTION 'Frozen recipient consent snapshot was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Frozen recipient consent snapshot was mutable' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%snapshot identity is immutable%' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM campaigns.recipients
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000965';
    RAISE EXCEPTION 'Frozen recipient snapshot was deletable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Frozen recipient snapshot was deletable' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE campaigns.runs SET total_recipients = 99
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000964';
    RAISE EXCEPTION 'Frozen run snapshot was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Frozen run snapshot was mutable' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%run snapshot is immutable%' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE campaigns.timeline SET event_type = 'campaigns.mutated'
    WHERE campaign_id = 'aaaaaaaa-0000-0000-0000-000000000963';
    RAISE EXCEPTION 'Append-only campaign timeline was mutable';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Append-only campaign timeline was mutable' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO campaigns.recipients (
      tenant_id, run_id, campaign_id, customer_id, channel, recipient_key,
      consent_status_snapshot, status
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000964',
      'aaaaaaaa-0000-0000-0000-000000000963',
      'aaaaaaaa-0000-0000-0000-000000000961',
      'EMAIL', repeat('c', 64), 'OPTED_IN', 'PENDING'
    );
    RAISE EXCEPTION 'Duplicate frozen recipient was allowed in one run';
  EXCEPTION WHEN unique_violation THEN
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
  'campaigns-rls-b'
);

DO $$
DECLARE visible_count integer;
BEGIN
  SELECT count(*) INTO visible_count FROM campaigns.campaigns
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000963';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A campaign'; END IF;

  SELECT count(*) INTO visible_count FROM campaigns.audiences
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000962';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A audience'; END IF;

  SELECT count(*) INTO visible_count FROM campaigns.recipients
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000965';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A recipient'; END IF;

  BEGIN
    INSERT INTO campaigns.audience_members (tenant_id, audience_id, customer_id)
    VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000962',
      'aaaaaaaa-0000-0000-0000-000000000961'
    );
    RAISE EXCEPTION 'Cross-tenant audience membership was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant audience membership was allowed' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
