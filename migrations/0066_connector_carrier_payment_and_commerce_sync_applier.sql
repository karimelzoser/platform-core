-- Workstream 7 fifth increment:
-- 1. Seed connector definitions for the real generic carrier and generic
--    payment adapters (flag-gated registration; a seeded definition alone
--    enables no route) and refresh the Shopify/WooCommerce manifests with
--    the optional canonical storeId binding setting.
-- 2. Commerce sync applier ledger: commerce.sync_command_applications
--    tracks each deduped commerce.sync.command_received outbox event
--    through claim -> apply -> applied/dead-letter, so canonical
--    product/order/customer upserts are idempotent and tenant-isolated.
--    The outbox itself is a publish transport (events are marked
--    PUBLISHED by the publisher), so consumption state lives here, not
--    on the outbox row.
-- 3. DELETE on commerce.order_lines only: applying an order upsert
--    replaces its lines atomically inside the tenant transaction (RLS
--    still applies); no other commerce table gains DELETE.

BEGIN;

INSERT INTO integrations.connector_definitions (key, version, category, display_name, manifest)
VALUES
    ('generic-carrier', '1.0.0', 'SHIPPING', 'Generic Carrier',
     '{
       "key": "generic-carrier",
       "version": "1.0.0",
       "category": "SHIPPING",
       "capabilities": ["webhooks", "provider.assets", "provider.actions"],
       "credentialSchema": {
         "type": "secret-reference",
         "description": "secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only"
       },
       "settingsSchema": {
         "type": "object",
         "properties": {
           "accountLabel": { "type": "string" },
           "defaultServiceCode": { "type": "string" },
           "origin": { "type": "object" },
           "webhookTimestampToleranceSeconds": { "type": "integer", "minimum": 60, "maximum": 3600 }
         },
         "additionalProperties": false
       }
     }'::jsonb),
    ('generic-payment', '1.0.0', 'PAYMENT', 'Generic Payment',
     '{
       "key": "generic-payment",
       "version": "1.0.0",
       "category": "PAYMENT",
       "capabilities": ["webhooks", "provider.assets", "provider.actions"],
       "credentialSchema": {
         "type": "secret-reference",
         "description": "secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only"
       },
       "settingsSchema": {
         "type": "object",
         "properties": {
           "accountLabel": { "type": "string" },
           "defaultCurrency": { "type": "string", "pattern": "^[A-Z]{3}$" },
           "successUrl": { "type": "string", "format": "uri" },
           "cancelUrl": { "type": "string", "format": "uri" },
           "webhookTimestampToleranceSeconds": { "type": "integer", "minimum": 60, "maximum": 3600 }
         },
         "additionalProperties": false
       }
     }'::jsonb)
ON CONFLICT (key) DO UPDATE
SET version = EXCLUDED.version,
    category = EXCLUDED.category,
    display_name = EXCLUDED.display_name,
    manifest = EXCLUDED.manifest,
    enabled = true,
    updated_at = now();

-- Refresh commerce manifests with the optional storeId binding. Only the
-- settingsSchema properties change; key/version/category are unchanged.
UPDATE integrations.connector_definitions
SET manifest = jsonb_set(
      manifest,
      '{settingsSchema,properties,storeId}',
      '{"type": "string", "format": "uuid"}'::jsonb,
      true
    ),
    updated_at = now()
WHERE key IN ('shopify-public-app', 'woocommerce');

CREATE TABLE commerce.sync_command_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  outbox_event_id uuid NOT NULL,
  connection_id uuid,
  provider text NOT NULL CHECK (provider IN ('shopify', 'woocommerce')),
  command text NOT NULL
    CHECK (command IN ('product.upsert', 'order.upsert', 'customer.upsert', 'store.uninstalled')),
  external_id text NOT NULL CHECK (length(trim(external_id)) BETWEEN 1 AND 500),
  dedupe_key text NOT NULL CHECK (length(trim(dedupe_key)) BETWEEN 1 AND 1000),
  data_hash text NOT NULL CHECK (data_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'PROCESSING'
    CHECK (state IN ('PROCESSING', 'APPLIED', 'FAILED', 'DEAD_LETTER')),
  store_id uuid,
  canonical_id uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claimed_by text,
  claimed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, outbox_event_id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, connection_id)
    REFERENCES integrations.connections(tenant_id, id),
  FOREIGN KEY (tenant_id, store_id)
    REFERENCES commerce.stores(tenant_id, id),
  CONSTRAINT commerce_sync_application_applied_timestamp CHECK (
    (state = 'APPLIED' AND applied_at IS NOT NULL) OR state <> 'APPLIED'
  )
);
CREATE INDEX commerce_sync_applications_due_idx
  ON commerce.sync_command_applications (state, next_attempt_at, created_at)
  WHERE state IN ('PROCESSING', 'FAILED');
CREATE INDEX commerce_sync_applications_connection_idx
  ON commerce.sync_command_applications (tenant_id, connection_id, state, updated_at DESC);
CREATE TRIGGER commerce_sync_applications_touch_updated_at
  BEFORE UPDATE ON commerce.sync_command_applications
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE commerce.sync_command_applications ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON commerce.sync_command_applications
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON commerce.sync_command_applications TO platform_app;
REVOKE DELETE, TRUNCATE ON commerce.sync_command_applications FROM platform_app;
GRANT DELETE ON commerce.order_lines TO platform_app;

-- Controlled cross-tenant claiming for the trusted worker only, mirroring
-- platform.claim_outbox_events (0005). Claims deduped commerce sync
-- command events that have no application row yet, or whose application
-- is due for retry / lease-expired. APPLIED and DEAD_LETTER rows are
-- never re-claimed, so an unchanged re-sync stays an idempotent no-op.
CREATE OR REPLACE FUNCTION commerce.claim_sync_commands(
    p_worker_id text,
    p_batch_size integer DEFAULT 25,
    p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
    application_id uuid,
    outbox_event_id uuid,
    tenant_id uuid,
    dedupe_key text,
    data jsonb,
    attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce, platform
AS $$
BEGIN
    IF length(trim(p_worker_id)) = 0 OR p_batch_size NOT BETWEEN 1 AND 100
       OR p_lease_seconds NOT BETWEEN 10 AND 900 THEN
        RAISE EXCEPTION 'invalid commerce sync claim parameters';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT event.id AS event_id,
               event.tenant_id AS event_tenant_id,
               coalesce(event.dedupe_key, 'commerce-sync:event:' || event.id::text) AS event_dedupe_key,
               event.data AS event_data
        FROM platform.outbox_events AS event
        LEFT JOIN commerce.sync_command_applications AS application
          ON application.tenant_id = event.tenant_id
         AND application.outbox_event_id = event.id
        WHERE event.event_type = 'commerce.sync.command_received'
          AND (
            application.id IS NULL
            OR (
              application.state IN ('PROCESSING', 'FAILED')
              AND application.next_attempt_at <= now()
              AND (application.claimed_at IS NULL
                   OR application.claimed_at < now() - make_interval(secs => p_lease_seconds))
            )
          )
        ORDER BY event.occurred_at, event.id
        FOR UPDATE OF event SKIP LOCKED
        LIMIT p_batch_size
    ),
    claimed AS (
        INSERT INTO commerce.sync_command_applications (
            tenant_id, outbox_event_id, connection_id, provider, command,
            external_id, dedupe_key, data_hash, state, claimed_by, claimed_at
        )
        SELECT candidate.event_tenant_id,
               candidate.event_id,
               nullif(candidate.event_data ->> 'connectionId', '')::uuid,
               candidate.event_data -> 'command' ->> 'provider',
               candidate.event_data -> 'command' ->> 'command',
               candidate.event_data -> 'command' ->> 'externalId',
               candidate.event_dedupe_key,
               encode(sha256(convert_to(candidate.event_data::text, 'UTF8')), 'hex'),
               'PROCESSING',
               p_worker_id,
               now()
        FROM candidates AS candidate
        ON CONFLICT (tenant_id, outbox_event_id) DO UPDATE
        SET state = 'PROCESSING',
            claimed_by = EXCLUDED.claimed_by,
            claimed_at = now(),
            updated_at = now()
        WHERE commerce.sync_command_applications.state IN ('PROCESSING', 'FAILED')
        RETURNING commerce.sync_command_applications.id,
                  commerce.sync_command_applications.outbox_event_id,
                  commerce.sync_command_applications.tenant_id,
                  commerce.sync_command_applications.dedupe_key,
                  commerce.sync_command_applications.attempts
    )
    SELECT claimed.id,
           claimed.outbox_event_id,
           claimed.tenant_id,
           claimed.dedupe_key,
           candidate.event_data,
           claimed.attempts
    FROM claimed
    JOIN candidates AS candidate ON candidate.event_id = claimed.outbox_event_id;
END;
$$;

REVOKE ALL ON FUNCTION commerce.claim_sync_commands(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.claim_sync_commands(text, integer, integer) TO platform_app;

COMMIT;
