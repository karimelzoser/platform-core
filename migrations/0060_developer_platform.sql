BEGIN;
-- Developer Platform foundation (workstream 15, first increment).
--
--   1. developer.api_keys — tenant-scoped API keys. Only a per-key salted
--      SHA-256 hash is stored; the full key is shown once at creation.
--      `prefix` is the non-secret identifier used for display and for the
--      narrow pre-tenant resolver below. Scopes are permission codes
--      validated in the application against identity.permissions, the
--      creator's own permissions and a non-grantable set.
--   2. developer.webhook_subscriptions — outbound webhook targets for
--      allowlisted canonical outbox event types. The signing secret is
--      derived (HMAC of a platform master resolved through the existing
--      secret:// resolver, tenant, subscription and the stored salt) and
--      shown once; no raw secret value is stored, only the salt, the
--      master secret-reference and a short fingerprint.
--   3. developer.webhook_deliveries — one row per (subscription, event)
--      delivery with bounded attempts/backoff, claim lease, status,
--      response code and latency. Response bodies are never stored.
--
-- The developer.* permissions already exist in the 0002 catalog and role
-- templates; this migration only backfills instantiated system roles.
--
-- Every table is tenant-owned with FORCE RLS. The runtime role cannot
-- DELETE keys, subscriptions or deliveries (revoke/disable are statuses).
-- Cross-tenant access is limited to three narrow SECURITY DEFINER
-- functions, mirroring the webhook-ingress resolver (0006) and the
-- outbox claim (0005): resolve a presented key by prefix, materialize
-- deliveries from committed outbox events, and claim due deliveries.

CREATE SCHEMA IF NOT EXISTS developer;
GRANT USAGE ON SCHEMA developer TO platform_app;

CREATE TABLE developer.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  prefix text NOT NULL CHECK (prefix ~ '^prn_live_[a-z2-9]{10}$'),
  key_salt text NOT NULL CHECK (key_salt ~ '^[0-9a-f]{32}$'),
  key_hash text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (
    cardinality(scopes) BETWEEN 1 AND 40
  ),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);
-- The prefix is the pre-tenant lookup key, so it is globally unique.
CREATE UNIQUE INDEX developer_api_keys_prefix_idx
  ON developer.api_keys (prefix);
CREATE INDEX developer_api_keys_list_idx
  ON developer.api_keys (tenant_id, created_at DESC, id DESC);
CREATE TRIGGER developer_api_keys_touch_updated_at
  BEFORE UPDATE ON developer.api_keys
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE developer.webhook_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  url text NOT NULL CHECK (url ~ '^https://' AND length(url) <= 2048),
  event_types text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 64),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'disabled')),
  secret_salt text NOT NULL CHECK (secret_salt ~ '^[0-9a-f]{32}$'),
  -- Reference to the platform signing master in the secret resolver,
  -- never a secret value. The per-subscription secret is derived.
  secret_reference text NOT NULL CHECK (secret_reference LIKE 'secret://%'),
  secret_fingerprint text NOT NULL CHECK (secret_fingerprint ~ '^[0-9a-f]{12}$'),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  disabled_reason text
    CHECK (disabled_reason IS NULL OR length(trim(disabled_reason)) BETWEEN 1 AND 200),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'disabled') = (disabled_reason IS NOT NULL))
);
CREATE INDEX developer_webhook_subscriptions_list_idx
  ON developer.webhook_subscriptions (tenant_id, created_at DESC, id DESC);
CREATE INDEX developer_webhook_subscriptions_active_idx
  ON developer.webhook_subscriptions (tenant_id)
  WHERE status = 'active';
CREATE TRIGGER developer_webhook_subscriptions_touch_updated_at
  BEFORE UPDATE ON developer.webhook_subscriptions
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE developer.webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  subscription_id uuid NOT NULL,
  -- Canonical outbox event this delivery carries; NULL for test sends,
  -- whose payload is the synthetic test envelope.
  event_id uuid,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.]{2,127}$'),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  claimed_by text,
  last_status_code integer CHECK (
    last_status_code IS NULL OR last_status_code BETWEEN 100 AND 599
  ),
  last_latency_ms integer CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  -- Bounded failure summary (code/message); response bodies never stored.
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 500),
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, subscription_id)
    REFERENCES developer.webhook_subscriptions (tenant_id, id),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL))
);
-- One delivery per subscription per canonical event; materialization is
-- idempotent against this index.
CREATE UNIQUE INDEX developer_webhook_deliveries_event_idx
  ON developer.webhook_deliveries (tenant_id, subscription_id, event_id)
  WHERE event_id IS NOT NULL;
CREATE INDEX developer_webhook_deliveries_due_idx
  ON developer.webhook_deliveries (next_attempt_at, created_at)
  WHERE status = 'pending';
CREATE INDEX developer_webhook_deliveries_list_idx
  ON developer.webhook_deliveries (tenant_id, subscription_id, created_at DESC, id DESC);
CREATE TRIGGER developer_webhook_deliveries_touch_updated_at
  BEFORE UPDATE ON developer.webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE developer.api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE developer.api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON developer.api_keys
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE developer.webhook_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE developer.webhook_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON developer.webhook_subscriptions
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE developer.webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE developer.webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON developer.webhook_deliveries
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Keys revoke, subscriptions disable, deliveries are the log: the
-- runtime role never deletes any of them.
GRANT SELECT, INSERT, UPDATE ON developer.api_keys TO platform_app;
GRANT SELECT, INSERT, UPDATE ON developer.webhook_subscriptions TO platform_app;
GRANT SELECT, INSERT, UPDATE ON developer.webhook_deliveries TO platform_app;
REVOKE DELETE, TRUNCATE ON developer.api_keys,
  developer.webhook_subscriptions, developer.webhook_deliveries
  FROM platform_app;

-- Narrow pre-tenant resolver for a presented API key, mirroring
-- integrations.resolve_webhook_connection (0006). It returns only what
-- authentication needs: tenant, key id, salt/hash for constant-time
-- comparison in the application, scopes and lifecycle timestamps. The
-- caller still verifies the secret; a prefix alone authenticates nobody.
CREATE OR REPLACE FUNCTION developer.resolve_api_key(p_prefix text)
RETURNS TABLE (
  tenant_id uuid,
  key_id uuid,
  key_salt text,
  key_hash text,
  scopes text[],
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, developer
AS $$
  SELECT k.tenant_id, k.id, k.key_salt, k.key_hash, k.scopes,
         k.expires_at, k.revoked_at, k.last_used_at
  FROM developer.api_keys AS k
  WHERE k.prefix = p_prefix;
$$;
REVOKE ALL ON FUNCTION developer.resolve_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer.resolve_api_key(text) TO platform_app;

-- Materializes delivery rows for committed outbox events matching active
-- subscriptions. Runs in the worker after the domain transaction has
-- committed (provider calls happen later still, from the claimed
-- delivery), so subscribers only ever see committed events. Bounded to
-- events from the last 7 days and after the subscription was created;
-- the unique index makes re-runs no-ops. Payload is the canonical
-- envelope snapshot; event data never contains secrets by contract.
CREATE OR REPLACE FUNCTION developer.materialize_webhook_deliveries(
  p_limit integer DEFAULT 200
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, developer, platform
AS $$
DECLARE
  inserted integer;
BEGIN
  IF p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid materialize limit';
  END IF;
  WITH candidates AS (
    SELECT subscription.tenant_id,
           subscription.id AS subscription_id,
           event.id AS event_id,
           event.event_type,
           jsonb_build_object(
             'id', event.id,
             'type', event.event_type,
             'version', event.event_version,
             'tenantId', event.tenant_id,
             'occurredAt', event.occurred_at,
             'source', event.source,
             'correlationId', event.correlation_id,
             'resource', jsonb_build_object(
               'type', event.resource_type, 'id', event.resource_id
             ),
             'data', event.data
           ) AS payload
    FROM developer.webhook_subscriptions AS subscription
    JOIN platform.outbox_events AS event
      ON event.tenant_id = subscription.tenant_id
     AND event.event_type = ANY (subscription.event_types)
     AND event.occurred_at >= subscription.created_at
     AND event.occurred_at >= now() - interval '7 days'
    WHERE subscription.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM developer.webhook_deliveries AS delivery
        WHERE delivery.tenant_id = subscription.tenant_id
          AND delivery.subscription_id = subscription.id
          AND delivery.event_id = event.id
      )
    ORDER BY event.occurred_at, event.id
    LIMIT p_limit
  ),
  created AS (
    INSERT INTO developer.webhook_deliveries (
      tenant_id, subscription_id, event_id, event_type, payload
    )
    SELECT tenant_id, subscription_id, event_id, event_type, payload
    FROM candidates
    ON CONFLICT (tenant_id, subscription_id, event_id)
      WHERE event_id IS NOT NULL DO NOTHING
    RETURNING id
  )
  SELECT count(*) INTO inserted FROM created;
  RETURN inserted;
END;
$$;
REVOKE ALL ON FUNCTION developer.materialize_webhook_deliveries(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer.materialize_webhook_deliveries(integer) TO platform_app;

-- Leased cross-tenant claiming of due deliveries for the trusted worker,
-- mirroring platform.claim_outbox_events (0005). Disabled subscriptions
-- are skipped so disabling stops delivery immediately; their pending
-- rows stay visible in the log.
CREATE OR REPLACE FUNCTION developer.claim_webhook_deliveries(
  p_worker_id text,
  p_batch_size integer DEFAULT 25,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
  delivery_id uuid,
  tenant_id uuid,
  subscription_id uuid,
  event_type text,
  payload jsonb,
  attempts integer,
  subscription_url text,
  secret_salt text,
  secret_reference text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, developer
AS $$
BEGIN
  IF length(trim(p_worker_id)) = 0
     OR p_batch_size NOT BETWEEN 1 AND 100
     OR p_lease_seconds NOT BETWEEN 10 AND 900 THEN
    RAISE EXCEPTION 'invalid webhook claim parameters';
  END IF;
  RETURN QUERY
  WITH candidates AS (
    SELECT delivery.id
    FROM developer.webhook_deliveries AS delivery
    JOIN developer.webhook_subscriptions AS subscription
      ON subscription.tenant_id = delivery.tenant_id
     AND subscription.id = delivery.subscription_id
    WHERE delivery.status = 'pending'
      AND delivery.next_attempt_at <= now()
      AND subscription.status = 'active'
      AND (delivery.claimed_at IS NULL
           OR delivery.claimed_at < now() - make_interval(secs => p_lease_seconds))
    ORDER BY delivery.next_attempt_at, delivery.created_at, delivery.id
    FOR UPDATE OF delivery SKIP LOCKED
    LIMIT p_batch_size
  ),
  claimed AS (
    UPDATE developer.webhook_deliveries AS delivery
    SET claimed_at = now(), claimed_by = p_worker_id
    FROM candidates
    WHERE delivery.id = candidates.id
    RETURNING delivery.*
  )
  SELECT claimed.id, claimed.tenant_id, claimed.subscription_id,
         claimed.event_type, claimed.payload, claimed.attempts,
         subscription.url, subscription.secret_salt,
         subscription.secret_reference
  FROM claimed
  JOIN developer.webhook_subscriptions AS subscription
    ON subscription.tenant_id = claimed.tenant_id
   AND subscription.id = claimed.subscription_id;
END;
$$;
REVOKE ALL ON FUNCTION developer.claim_webhook_deliveries(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer.claim_webhook_deliveries(text, integer, integer)
  TO platform_app;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN (
    'developer.api_keys.read', 'developer.api_keys.manage',
    'developer.webhooks.read', 'developer.webhooks.manage'
  )
ON CONFLICT DO NOTHING;

-- Migrator probe: fail the migration rather than ship a tenant table
-- without forced RLS or with runtime DELETE.
DO $$
DECLARE
  probe record;
BEGIN
  FOR probe IN
    SELECT relname, relrowsecurity, relforcerowsecurity
    FROM pg_class
    WHERE relnamespace = 'developer'::regnamespace
      AND relname IN ('api_keys', 'webhook_subscriptions', 'webhook_deliveries')
  LOOP
    IF NOT probe.relrowsecurity OR NOT probe.relforcerowsecurity THEN
      RAISE EXCEPTION 'developer.% must have FORCE ROW LEVEL SECURITY', probe.relname;
    END IF;
    IF has_table_privilege('platform_app', 'developer.' || probe.relname, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE developer.%', probe.relname;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
