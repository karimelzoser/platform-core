import type { ConnectorManifest } from '@platform/contracts';
import type { MessagingConnector } from './index.js';
import {
  createMetaMessagingConnector,
  type MetaMessagingConnectorOptions,
} from './meta-messaging.js';

/**
 * Real Instagram Messaging adapter (workstream 7, second increment),
 * separate from the `development-instagram-messaging` fixture. Registers
 * only when `ENABLE_INSTAGRAM_MESSAGING_CONNECTOR=true`; otherwise
 * production has no Instagram route (fail closed, never a fixture
 * fallback). Per-connection settings: `instagramAccountId` (required),
 * optional `pageId`, `graphApiVersion`, optional
 * `webhookTimestampToleranceSeconds`. The resolved secret is a JSON bundle
 * `{accessToken, appSecret, verifyToken?}` referenced by `secret://` only.
 * See `meta-messaging.ts` for the shared contract and honest limits
 * (staging certification with real Meta credentials is still owed).
 */

export const INSTAGRAM_MESSAGING_CONNECTOR_KEY = 'instagram-messaging';

export const INSTAGRAM_MESSAGING_SUPPORTED_ACTION_TYPES = [
  'instagram.message.send_text',
  'instagram.message.send_attachment',
] as const;

export const instagramMessagingManifest: ConnectorManifest = {
  key: INSTAGRAM_MESSAGING_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'MESSAGING',
  capabilities: ['messaging.inbound', 'messaging.outbound', 'webhooks', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {accessToken, appSecret, verifyToken?}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['instagramAccountId'],
    properties: {
      instagramAccountId: { type: 'string' },
      pageId: { type: 'string' },
      graphApiVersion: { type: 'string', pattern: '^v[0-9]+\\.[0-9]+$' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
    },
    additionalProperties: false,
  },
};

export type InstagramMessagingConnectorOptions = MetaMessagingConnectorOptions;

export function createInstagramMessagingConnector(
  options: InstagramMessagingConnectorOptions,
): MessagingConnector {
  return createMetaMessagingConnector(
    {
      manifest: instagramMessagingManifest,
      eventPrefix: 'instagram',
      channel: 'INSTAGRAM',
      webhookObject: 'instagram',
      assetIdSetting: 'instagramAccountId',
      assetType: 'instagram_account',
      assetFields: 'id,username,name',
      textMaxLength: 1_000,
      attachmentTypes: ['image', 'video', 'audio'],
      includeMessagingType: false,
      includeMetadata: false,
      sendTextActionType: INSTAGRAM_MESSAGING_SUPPORTED_ACTION_TYPES[0],
      sendAttachmentActionType: INSTAGRAM_MESSAGING_SUPPORTED_ACTION_TYPES[1],
    },
    options,
  );
}
