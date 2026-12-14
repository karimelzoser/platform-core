-- Workstream 7 fourth increment: seed connector definitions for the real
-- Shopify and WooCommerce commerce adapters so connect() can bind each
-- runtime adapter to a registered definition. Manifests match
-- @platform/connectors exactly (key/version are checked at connect time).
--
-- No new tenant-owned table is created, so no new RLS policy is required:
-- connector_definitions is global platform configuration (no tenant_id) as
-- established in migration 0004, and these rows carry no tenant data or
-- secrets. Registration stays flag-gated in the API/worker
-- (ENABLE_SHOPIFY_CONNECTOR / ENABLE_WOOCOMMERCE_CONNECTOR); a seeded
-- definition alone enables no route.

BEGIN;

INSERT INTO integrations.connector_definitions (key, version, category, display_name, manifest)
VALUES
    ('shopify-public-app', '1.0.0', 'COMMERCE', 'Shopify',
     '{
       "key": "shopify-public-app",
       "version": "1.0.0",
       "category": "COMMERCE",
       "capabilities": [
         "webhooks",
         "sync",
         "provider.assets",
         "provider.actions"
       ],
       "credentialSchema": {
         "type": "secret-reference",
         "description": "secret:// reference to a JSON bundle {accessToken, webhookSecret}; resolved at provider-call time only"
       },
       "settingsSchema": {
         "type": "object",
         "required": [
           "shopDomain"
         ],
         "properties": {
           "shopDomain": {
             "type": "string",
             "pattern": "^[a-z0-9][a-z0-9-]*\\.myshopify\\.com$"
           },
           "apiVersion": {
             "type": "string",
             "pattern": "^20[0-9]{2}-((01)|(04)|(07)|(10))$"
           },
           "defaultCurrency": {
             "type": "string",
             "pattern": "^[A-Z]{3}$"
           }
         },
         "additionalProperties": false
       }
     }'::jsonb),
    ('woocommerce', '1.0.0', 'COMMERCE', 'WooCommerce',
     '{
       "key": "woocommerce",
       "version": "1.0.0",
       "category": "COMMERCE",
       "capabilities": [
         "webhooks",
         "sync",
         "provider.assets",
         "provider.actions"
       ],
       "credentialSchema": {
         "type": "secret-reference",
         "description": "secret:// reference to a JSON bundle {consumerKey, consumerSecret, webhookSecret}; resolved at provider-call time only"
       },
       "settingsSchema": {
         "type": "object",
         "required": [
           "storeUrl"
         ],
         "properties": {
           "storeUrl": {
             "type": "string",
             "format": "uri"
           },
           "defaultCurrency": {
             "type": "string",
             "pattern": "^[A-Z]{3}$"
           }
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

COMMIT;
