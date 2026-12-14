-- Workstream 7 first increment: real WhatsApp Cloud API adapter support.
--
-- 1. Webhook ingress resolves the per-connection secret reference and bounded
--    settings so the adapter can verify Meta's X-Hub-Signature-256 with that
--    connection's own app secret (audit P1-5). The reference is an opaque
--    secret:// pointer, never a secret value; resolution happens in the API
--    process at verify time through the protected secret resolver.
-- 2. Seed the whatsapp-cloud-api connector definition so connect() can bind
--    the runtime adapter to a registered definition. The manifest must match
--    whatsappCloudApiManifest in @platform/connectors exactly (key/version
--    are checked at connect time).
--
-- No new tenant-owned table is created, so no new RLS policy is required.
-- connector_definitions is global platform configuration (no tenant_id) as
-- established in migration 0004. The resolver function remains the only
-- pre-tenant lookup available to the runtime role and stays SECURITY
-- DEFINER with a pinned search_path.

BEGIN;

DROP FUNCTION IF EXISTS integrations.resolve_webhook_connection(text, uuid);

CREATE FUNCTION integrations.resolve_webhook_connection(
    p_connector_key text,
    p_connection_id uuid
)
RETURNS TABLE (
    tenant_id uuid,
    connection_id uuid,
    connector_key text,
    connection_status text,
    secret_reference text,
    settings jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, integrations
AS $$
    SELECT c.tenant_id, c.id, c.connector_key, c.status, s.reference, c.settings
    FROM integrations.connections AS c
    LEFT JOIN integrations.secret_references AS s
      ON s.tenant_id = c.tenant_id
     AND s.id = c.secret_reference_id
     AND s.state IN ('ACTIVE', 'ROTATING')
    WHERE c.connector_key = p_connector_key
      AND c.id = p_connection_id;
$$;

REVOKE ALL ON FUNCTION integrations.resolve_webhook_connection(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations.resolve_webhook_connection(text, uuid) TO platform_app;

INSERT INTO integrations.connector_definitions (key, version, category, display_name, manifest)
VALUES (
    'whatsapp-cloud-api',
    '1.0.0',
    'MESSAGING',
    'WhatsApp Cloud API',
    '{
      "key": "whatsapp-cloud-api",
      "version": "1.0.0",
      "category": "MESSAGING",
      "capabilities": ["messaging.inbound", "messaging.outbound", "webhooks", "provider.actions"],
      "credentialSchema": {
        "type": "secret-reference",
        "description": "secret:// reference to a JSON bundle {accessToken, appSecret, verifyToken?}; resolved at provider-call time only"
      },
      "settingsSchema": {
        "type": "object",
        "required": ["phoneNumberId"],
        "properties": {
          "phoneNumberId": { "type": "string" },
          "whatsappBusinessAccountId": { "type": "string" },
          "graphApiVersion": { "type": "string", "pattern": "^v[0-9]+\\.[0-9]+$" },
          "webhookTimestampToleranceSeconds": { "type": "integer", "minimum": 60, "maximum": 604800 }
        },
        "additionalProperties": false
      }
    }'::jsonb
)
ON CONFLICT (key) DO UPDATE
SET version = EXCLUDED.version,
    category = EXCLUDED.category,
    display_name = EXCLUDED.display_name,
    manifest = EXCLUDED.manifest,
    enabled = true,
    updated_at = now();

COMMIT;
