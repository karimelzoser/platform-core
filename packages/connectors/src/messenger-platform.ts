import type { ConnectorManifest } from '@platform/contracts';
import type { MessagingConnector } from './index.js';
import {
  createMetaMessagingConnector,
  type MetaMessagingConnectorOptions,
} from './meta-messaging.js';

/**
 * Real Messenger Platform adapter (workstream 7, second increment),
 * separate from the `development-messenger-platform` fixture. Registers
 * only when `ENABLE_MESSENGER_PLATFORM_CONNECTOR=true`; otherwise
 * production has no Messenger route (fail closed, never a fixture
 * fallback). Per-connection settings: `pageId` (required),
 * `graphApiVersion`, optional `webhookTimestampToleranceSeconds`. The
 * resolved secret is a JSON bundle `{accessToken, appSecret, verifyToken?}`
 * referenced by `secret://` only. See `meta-messaging.ts` for the shared
 * contract and honest limits (staging certification with real Meta
 * credentials is still owed).
 */

export const MESSENGER_PLATFORM_CONNECTOR_KEY = 'messenger-platform';

export const MESSENGER_PLATFORM_SUPPORTED_ACTION_TYPES = [
  'messenger.message.send_text',
  'messenger.message.send_attachment',
] as const;

export const messengerPlatformManifest: ConnectorManifest = {
  key: MESSENGER_PLATFORM_CONNECTOR_KEY,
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
    required: ['pageId'],
    properties: {
      pageId: { type: 'string' },
      graphApiVersion: { type: 'string', pattern: '^v[0-9]+\\.[0-9]+$' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
    },
    additionalProperties: false,
  },
};

export type MessengerPlatformConnectorOptions = MetaMessagingConnectorOptions;

export function createMessengerPlatformConnector(
  options: MessengerPlatformConnectorOptions,
): MessagingConnector {
  return createMetaMessagingConnector(
    {
      manifest: messengerPlatformManifest,
      eventPrefix: 'messenger',
      channel: 'MESSENGER',
      webhookObject: 'page',
      assetIdSetting: 'pageId',
      assetType: 'facebook_page',
      assetFields: 'id,name',
      textMaxLength: 2_000,
      attachmentTypes: ['image', 'audio', 'video', 'file'],
      includeMessagingType: true,
      includeMetadata: true,
      sendTextActionType: MESSENGER_PLATFORM_SUPPORTED_ACTION_TYPES[0],
      sendAttachmentActionType: MESSENGER_PLATFORM_SUPPORTED_ACTION_TYPES[1],
    },
    options,
  );
}
