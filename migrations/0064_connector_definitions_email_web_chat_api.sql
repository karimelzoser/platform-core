-- Workstream 7 increments 2-3: seed connector definitions for the real
-- Instagram Messaging, Messenger Platform, Email, Web Chat and generic API
-- adapters so connect() can bind each runtime adapter to a registered
-- definition (the increment-2 adapters shipped without this seed; the
-- WhatsApp seed is migration 0053). Manifests must match @platform/connectors
-- exactly (key/version are checked at connect time).
--
-- No new tenant-owned table is created, so no new RLS policy is required:
-- connector_definitions is global platform configuration (no tenant_id) as
-- established in migration 0004, and these rows carry no tenant data or
-- secrets. Registration stays flag-gated in the API/worker; a seeded
-- definition alone enables no route.

BEGIN;

INSERT INTO integrations.connector_definitions (key, version, category, display_name, manifest)
VALUES
    ('instagram-messaging', '1.0.0', 'MESSAGING', 'Instagram Messaging',
     '{
           "key": "instagram-messaging",
           "version": "1.0.0",
           "category": "MESSAGING",
           "capabilities": [
                 "messaging.inbound",
                 "messaging.outbound",
                 "webhooks",
                 "provider.actions"
           ],
           "credentialSchema": {
                 "type": "secret-reference",
                 "description": "secret:// reference to a JSON bundle {accessToken, appSecret, verifyToken?}; resolved at provider-call time only"
           },
           "settingsSchema": {
                 "type": "object",
                 "required": [
                       "instagramAccountId"
                 ],
                 "properties": {
                       "instagramAccountId": {
                             "type": "string"
                       },
                       "pageId": {
                             "type": "string"
                       },
                       "graphApiVersion": {
                             "type": "string",
                             "pattern": "^v[0-9]+\\.[0-9]+$"
                       },
                       "webhookTimestampToleranceSeconds": {
                             "type": "integer",
                             "minimum": 60,
                             "maximum": 604800
                       }
                 },
                 "additionalProperties": false
           }
     }'::jsonb),
    ('messenger-platform', '1.0.0', 'MESSAGING', 'Messenger Platform',
     '{
           "key": "messenger-platform",
           "version": "1.0.0",
           "category": "MESSAGING",
           "capabilities": [
                 "messaging.inbound",
                 "messaging.outbound",
                 "webhooks",
                 "provider.actions"
           ],
           "credentialSchema": {
                 "type": "secret-reference",
                 "description": "secret:// reference to a JSON bundle {accessToken, appSecret, verifyToken?}; resolved at provider-call time only"
           },
           "settingsSchema": {
                 "type": "object",
                 "required": [
                       "pageId"
                 ],
                 "properties": {
                       "pageId": {
                             "type": "string"
                       },
                       "graphApiVersion": {
                             "type": "string",
                             "pattern": "^v[0-9]+\\.[0-9]+$"
                       },
                       "webhookTimestampToleranceSeconds": {
                             "type": "integer",
                             "minimum": 60,
                             "maximum": 604800
                       }
                 },
                 "additionalProperties": false
           }
     }'::jsonb),
    ('email', '1.0.0', 'EMAIL', 'Email',
     '{
           "key": "email",
           "version": "1.0.0",
           "category": "EMAIL",
           "capabilities": [
                 "messaging.inbound",
                 "messaging.outbound",
                 "webhooks",
                 "provider.actions"
           ],
           "credentialSchema": {
                 "type": "secret-reference",
                 "description": "secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only"
           },
           "settingsSchema": {
                 "type": "object",
                 "required": [
                       "fromAddress"
                 ],
                 "properties": {
                       "fromAddress": {
                             "type": "string",
                             "format": "email"
                       },
                       "fromName": {
                             "type": "string"
                       },
                       "replyTo": {
                             "type": "string",
                             "format": "email"
                       },
                       "defaultSubject": {
                             "type": "string"
                       },
                       "webhookTimestampToleranceSeconds": {
                             "type": "integer",
                             "minimum": 60,
                             "maximum": 3600
                       }
                 },
                 "additionalProperties": false
           }
     }'::jsonb),
    ('web-chat', '1.0.0', 'MESSAGING', 'Web Chat',
     '{
           "key": "web-chat",
           "version": "1.0.0",
           "category": "MESSAGING",
           "capabilities": [
                 "messaging.inbound",
                 "messaging.outbound",
                 "webhooks",
                 "provider.actions"
           ],
           "credentialSchema": {
                 "type": "secret-reference",
                 "description": "secret:// reference to a JSON bundle {sessionSigningSecret}; resolved at provider-call time only"
           },
           "settingsSchema": {
                 "type": "object",
                 "required": [
                       "siteId",
                       "allowedOrigins"
                 ],
                 "properties": {
                       "siteId": {
                             "type": "string"
                       },
                       "allowedOrigins": {
                             "type": "array",
                             "items": {
                                   "type": "string"
                             }
                       },
                       "sessionTtlSeconds": {
                             "type": "integer",
                             "minimum": 300,
                             "maximum": 86400
                       },
                       "maxMessagesPerMinute": {
                             "type": "integer",
                             "minimum": 1,
                             "maximum": 120
                       },
                       "maxMessageLength": {
                             "type": "integer",
                             "minimum": 1,
                             "maximum": 20000
                       }
                 },
                 "additionalProperties": false
           }
     }'::jsonb),
    ('api', '1.0.0', 'GENERIC', 'Generic API',
     '{
           "key": "api",
           "version": "1.0.0",
           "category": "GENERIC",
           "capabilities": [
                 "messaging.inbound",
                 "messaging.outbound",
                 "webhooks",
                 "provider.actions"
           ],
           "credentialSchema": {
                 "type": "secret-reference",
                 "description": "secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only"
           },
           "settingsSchema": {
                 "type": "object",
                 "required": [
                       "callbackUrl"
                 ],
                 "properties": {
                       "callbackUrl": {
                             "type": "string",
                             "format": "uri"
                       },
                       "webhookTimestampToleranceSeconds": {
                             "type": "integer",
                             "minimum": 60,
                             "maximum": 3600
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
