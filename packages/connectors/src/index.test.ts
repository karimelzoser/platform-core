import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConnectorRegistry,
  ConnectorError,
  buildInstagramTextRequest,
  buildMessengerTextRequest,
  developmentApiConnector,
  developmentInstagramMessagingConnector,
  developmentMessengerPlatformConnector,
  developmentWebChatConnector,
  developmentWhatsAppCloudApiConnector,
  buildWhatsAppTextRequest,
  parseMessagingDeliveryReceipt,
  parseVerifiedConsentWebhook,
  outboundMessageResultSchema,
  parseInboundMessagingWebhook,
  providerBoundaries,
  providerBoundary,
  toConnectorError,
  type WebhookEnvelope,
} from './index.js';
import { signDevelopmentWebChatWebhook } from './development-web-chat.js';
import { signDevelopmentApiWebhook } from './development-api.js';
import { signDevelopmentInstagramMessagingWebhook } from './development-instagram-messaging.js';
import { signDevelopmentMessengerPlatformWebhook } from './development-messenger-platform.js';
import { signDevelopmentWhatsAppCloudApiWebhook } from './development-whatsapp-cloud-api.js';

const envelope: WebhookEnvelope = {
  deliveryId: 'provider-delivery-1',
  eventType: 'message.created',
  resource: { type: 'message', providerId: 'provider-message-1' },
  payload: {
    kind: 'messaging.inbound_message',
    channel: 'WEB_CHAT',
    providerConversationId: 'provider-conversation-1',
    providerMessageId: 'provider-message-1',
    body: 'Hello from the customer',
  },
};

void test('parses a bounded canonical inbound messaging payload', () => {
  assert.deepEqual(parseInboundMessagingWebhook(envelope), {
    kind: 'messaging.inbound_message',
    channel: 'WEB_CHAT',
    providerConversationId: 'provider-conversation-1',
    providerMessageId: 'provider-message-1',
    body: 'Hello from the customer',
  });
});

void test('parses a bounded canonical outbound delivery receipt', () => {
  assert.deepEqual(
    parseMessagingDeliveryReceipt({
      ...envelope,
      payload: {
        kind: 'messaging.delivery_receipt',
        providerMessageId: 'provider-message-2',
        status: 'DELIVERED',
        occurredAt: '2026-09-26T12:00:00.000Z',
      },
    }),
    {
      kind: 'messaging.delivery_receipt',
      providerMessageId: 'provider-message-2',
      status: 'DELIVERED',
      occurredAt: '2026-09-26T12:00:00.000Z',
    },
  );
  assert.equal(
    parseMessagingDeliveryReceipt({
      ...envelope,
      payload: {
        kind: 'messaging.delivery_receipt',
        providerMessageId: 'provider-message-2',
        status: 'FAILED',
        error: 'Provider error retained only in the delivery ledger',
      },
    })?.error,
    'Provider error retained only in the delivery ledger',
  );
  assert.equal(
    parseMessagingDeliveryReceipt({ ...envelope, payload: { kind: 'messaging.delivery_receipt' } }),
    undefined,
  );
});

void test('does not treat unrelated webhook payloads as inbound messages', () => {
  assert.equal(
    parseInboundMessagingWebhook({ ...envelope, payload: { kind: 'commerce.order.updated' } }),
    undefined,
  );
  assert.equal(parseInboundMessagingWebhook(envelope, ['API']), undefined);
});

void test('parses only a bounded provider-verified communication consent payload', () => {
  assert.deepEqual(
    parseVerifiedConsentWebhook({
      ...envelope,
      payload: {
        kind: 'crm.communication_consent_verified',
        customerId: 'aaaaaaaa-0000-0000-0000-000000000401',
        channel: 'EMAIL',
        providerConsentId: 'provider-consent-1',
      },
    }),
    {
      kind: 'crm.communication_consent_verified',
      customerId: 'aaaaaaaa-0000-0000-0000-000000000401',
      channel: 'EMAIL',
      providerConsentId: 'provider-consent-1',
    },
  );
  assert.equal(
    parseVerifiedConsentWebhook({
      ...envelope,
      payload: { kind: 'crm.communication_consent_verified', channel: 'EMAIL' },
    }),
    undefined,
  );
});

void test('requires a bounded provider result for an outbound dispatch', () => {
  assert.deepEqual(
    outboundMessageResultSchema.parse({
      providerMessageId: 'provider-message-2',
      acceptedAt: '2026-09-26T12:00:00.000Z',
    }),
    {
      providerMessageId: 'provider-message-2',
      acceptedAt: '2026-09-26T12:00:00.000Z',
    },
  );
  assert.equal(
    outboundMessageResultSchema.safeParse({ providerMessageId: '', acceptedAt: 'not-a-date' })
      .success,
    false,
  );
});

void test('maps unknown provider failures to a safe retryable error', () => {
  const known = new ConnectorError('RATE_LIMITED', true);
  assert.equal(toConnectorError(known), known);
  const mapped = toConnectorError(new Error('provider response leaked'));
  assert.equal(mapped.name, 'ConnectorError');
  assert.equal(mapped.message, 'UNKNOWN_PROVIDER_FAILURE');
  assert.equal(mapped.code, 'UNKNOWN_PROVIDER_FAILURE');
  assert.equal(mapped.retryable, true);
  assert.equal(new ConnectorError('RATE_LIMITED', true, 120).retryAfterSeconds, 120);
  assert.equal(new ConnectorError('RATE_LIMITED', true, 3_601).retryAfterSeconds, null);
});

void test('declares all planned provider families and their honest implementation states', () => {
  assert.deepEqual(
    providerBoundaries.map((boundary) => boundary.key),
    [
      'meta-embedded-signup',
      'whatsapp-cloud-api',
      'instagram-messaging',
      'messenger-platform',
      'email',
      'web-chat',
      'api',
      'shopify-public-app',
      'woocommerce',
      'generic-carrier',
      'generic-payment',
    ],
  );
  assert.equal(
    providerBoundary('meta-embedded-signup')?.implementationState,
    'DEVELOPMENT_FIXTURE',
  );
  assert.equal(providerBoundary('email')?.implementationState, 'REAL_ADAPTER_FLAG_GATED');
  assert.equal(
    providerBoundary('shopify-public-app')?.implementationState,
    'REAL_ADAPTER_FLAG_GATED',
  );
  assert.equal(providerBoundary('woocommerce')?.implementationState, 'REAL_ADAPTER_FLAG_GATED');
  assert.equal(
    providerBoundary('whatsapp-cloud-api')?.implementationState,
    'REAL_ADAPTER_FLAG_GATED',
  );
  assert.equal(
    providerBoundary('instagram-messaging')?.implementationState,
    'REAL_ADAPTER_FLAG_GATED',
  );
  assert.equal(
    providerBoundary('messenger-platform')?.implementationState,
    'REAL_ADAPTER_FLAG_GATED',
  );
  assert.equal(providerBoundary('web-chat')?.implementationState, 'REAL_ADAPTER_FLAG_GATED');
  assert.equal(providerBoundary('api')?.implementationState, 'REAL_ADAPTER_FLAG_GATED');
  assert.equal(providerBoundary('unknown-provider'), undefined);
});

void test('the development Web Chat fixture signs webhooks and preserves outbound idempotency', async () => {
  const rawBody = Buffer.from(JSON.stringify(envelope));
  assert.equal(
    await developmentWebChatConnector.verifyWebhook({
      headers: new Headers({
        'x-platform-development-signature': signDevelopmentWebChatWebhook(rawBody),
      }),
      rawBody,
    }),
    true,
  );
  assert.equal(
    await developmentWebChatConnector.verifyWebhook({ headers: new Headers(), rawBody }),
    false,
  );
  await developmentWebChatConnector.validateConnection({
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://web-chat/preview',
  });
  await assert.rejects(
    developmentWebChatConnector.validateConnection({
      settings: { allowDevelopmentFixture: true },
      secretReference: 'provider://not-development',
    }),
  );
  const request = {
    connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    providerConversationId: 'development-conversation-1',
    idempotencyKey: 'message-idempotency-key',
    body: 'Hello from a fixture',
    attachments: [],
  };
  const first = await developmentWebChatConnector.sendMessage(request);
  const retry = await developmentWebChatConnector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  assert.deepEqual(
    await developmentWebChatConnector.discoverAssets?.({
      connectionId: request.connectionId,
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://web-chat/preview',
    }),
    [
      {
        assetType: 'web_chat_channel',
        providerId: `development-web-chat:${request.connectionId}`,
        name: 'Development Web Chat',
        state: 'ACTIVE',
        attributes: { developmentOnly: true },
      },
    ],
  );
  assert.deepEqual(
    await developmentWebChatConnector.sync?.({
      connectionId: request.connectionId,
      kind: 'INITIAL',
      cursor: { highWaterMark: '2026-01-01T00:00:00.000Z' },
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://web-chat/preview',
    }),
    {
      cursor: {
        highWaterMark: '2026-01-01T00:00:00.000Z',
        developmentFixture: true,
        completed: true,
      },
      pages: 0,
      items: 0,
      hasMore: false,
      commands: [],
    },
  );
  const webhookSubscription = await developmentWebChatConnector.registerWebhook?.({
    connectionId: request.connectionId,
    callbackUrl: 'https://preview.example.test/v1/webhooks/development-web-chat/connection',
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://web-chat/preview',
  });
  assert.match(webhookSubscription?.providerSubscriptionId ?? '', /^development-webhook-/u);
  await developmentWebChatConnector.unregisterWebhook?.({
    connectionId: request.connectionId,
    callbackUrl: 'https://preview.example.test/v1/webhooks/development-web-chat/connection',
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://web-chat/preview',
    providerSubscriptionId: webhookSubscription?.providerSubscriptionId ?? 'missing',
  });

  const registry = new ConnectorRegistry();
  registry.register(developmentApiConnector);
  registry.register(developmentWebChatConnector);
  assert.deepEqual(registry.keys(), ['development-api', 'development-web-chat']);
  assert.ok(developmentWebChatConnector.manifest.capabilities.includes('provider.actions'));
});

void test('the development API fixture has an isolated signature and deterministic outbound identity', async () => {
  const rawBody = Buffer.from(JSON.stringify(envelope));
  assert.equal(
    await developmentApiConnector.verifyWebhook({
      headers: new Headers({
        'x-platform-development-api-signature': signDevelopmentApiWebhook(rawBody),
      }),
      rawBody,
    }),
    true,
  );
  await developmentApiConnector.validateConnection({
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://api/preview',
  });
  await assert.rejects(
    developmentApiConnector.validateConnection({
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://web-chat/preview',
    }),
  );
  const request = {
    connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    providerConversationId: 'development-api-conversation-1',
    idempotencyKey: 'api-message-idempotency-key',
    body: 'Hello from the API fixture',
    attachments: [],
  };
  const first = await developmentApiConnector.sendMessage(request);
  const retry = await developmentApiConnector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  assert.notEqual(
    first.providerMessageId,
    (await developmentWebChatConnector.sendMessage(request)).providerMessageId,
  );
  assert.ok(developmentApiConnector.manifest.capabilities.includes('provider.actions'));
  const action = await developmentApiConnector.executeAction?.({
    connectionId: request.connectionId,
    actionType: 'development.api.echo',
    idempotencyKey: 'api-action-idempotency-key',
    input: { safe: 'fixture data' },
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://api/preview',
  });
  assert.match(action?.providerActionId ?? '', /^development-api-action-/u);
  assert.deepEqual(action?.result, { echoed: { safe: 'fixture data' }, developmentOnly: true });
  if (!developmentApiConnector.executeAction)
    assert.fail('Development API fixture must expose typed provider actions');
  await assert.rejects(
    developmentApiConnector.executeAction({
      connectionId: request.connectionId,
      actionType: 'commerce.order.cancel',
      idempotencyKey: 'invalid-api-action',
      input: {},
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://api/preview',
    }),
  );
});

void test('the Meta-shaped WhatsApp fixture verifies signatures and normalizes bounded events', async () => {
  const inbound = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'whatsapp-business-account-1',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'phone-number-1' },
              messages: [
                {
                  id: 'wamid.inbound-1',
                  from: '+201000000000',
                  timestamp: '1780315200',
                  type: 'text',
                  text: { body: 'Hello from WhatsApp' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(inbound));
  assert.equal(
    await developmentWhatsAppCloudApiConnector.verifyWebhook({
      headers: new Headers({
        'x-hub-signature-256': signDevelopmentWhatsAppCloudApiWebhook(rawBody),
      }),
      rawBody,
    }),
    true,
  );
  assert.equal(
    await developmentWhatsAppCloudApiConnector.verifyWebhook({
      headers: new Headers({ 'x-hub-signature-256': 'sha256=not-a-valid-signature' }),
      rawBody,
    }),
    false,
  );
  assert.deepEqual(
    await developmentWhatsAppCloudApiConnector.normalizeWebhook({
      headers: new Headers(),
      body: inbound,
    }),
    {
      deliveryId: 'whatsapp:whatsapp-business-account-1:message:wamid.inbound-1',
      eventType: 'whatsapp.message.received',
      occurredAt: '2026-06-01T12:00:00.000Z',
      resource: { type: 'whatsapp_phone_number', providerId: 'phone-number-1' },
      payload: {
        kind: 'messaging.inbound_message',
        channel: 'WHATSAPP',
        providerConversationId: '+201000000000',
        providerMessageId: 'wamid.inbound-1',
        body: 'Hello from WhatsApp',
        sentAt: '2026-06-01T12:00:00.000Z',
      },
    },
  );
  const receipt = {
    ...inbound,
    entry: [
      {
        ...inbound.entry[0],
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'phone-number-1' },
              statuses: [
                {
                  id: 'wamid.outbound-1',
                  status: 'read',
                  timestamp: '1780315300',
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const normalizedReceipt = await developmentWhatsAppCloudApiConnector.normalizeWebhook({
    headers: new Headers(),
    body: receipt,
  });
  assert.equal(normalizedReceipt.payload.kind, 'messaging.delivery_receipt');
  assert.deepEqual(normalizedReceipt.payload, {
    kind: 'messaging.delivery_receipt',
    providerMessageId: 'wamid.outbound-1',
    status: 'READ',
    occurredAt: '2026-06-01T12:01:40.000Z',
  });
  await developmentWhatsAppCloudApiConnector.validateConnection({
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://whatsapp-cloud-api/preview',
  });
  await assert.rejects(
    developmentWhatsAppCloudApiConnector.validateConnection({
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://web-chat/preview',
    }),
  );
  assert.deepEqual(buildWhatsAppTextRequest({ to: '+201000000000', body: 'Test' }), {
    messaging_product: 'whatsapp',
    to: '201000000000',
    type: 'text',
    text: { body: 'Test' },
  });
  assert.throws(() => buildWhatsAppTextRequest({ to: 'not-a-phone', body: 'Test' }));
  const request = {
    connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    providerConversationId: '+201000000000',
    idempotencyKey: 'whatsapp-message-idempotency-key',
    body: 'Hello from the agent',
    attachments: [],
  };
  const first = await developmentWhatsAppCloudApiConnector.sendMessage(request);
  const retry = await developmentWhatsAppCloudApiConnector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  assert.match(first.providerMessageId, /^development-whatsapp-/u);
  await assert.rejects(
    developmentWhatsAppCloudApiConnector.sendMessage({
      ...request,
      attachments: [
        {
          storageKey: 'development/attachment-1',
          mediaType: 'IMAGE',
          contentType: 'image/png',
          fileName: 'attachment.png',
          byteSize: 1,
        },
      ],
    }),
    { code: 'UNSUPPORTED_OPERATION' },
  );
  const registry = new ConnectorRegistry();
  registry.register(developmentWhatsAppCloudApiConnector);
  assert.deepEqual(registry.keys(), ['development-whatsapp-cloud-api']);
});

void test('the Meta-shaped Instagram fixture verifies signatures and normalizes messages', async () => {
  const inbound = {
    object: 'instagram',
    entry: [
      {
        id: 'instagram-account-1',
        messaging: [
          {
            sender: { id: 'instagram-user-1' },
            recipient: { id: 'instagram-account-1' },
            timestamp: 1780315200000,
            message: { mid: 'instagram-message-1', text: 'Hello from Instagram' },
          },
        ],
      },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(inbound));
  assert.equal(
    await developmentInstagramMessagingConnector.verifyWebhook({
      headers: new Headers({
        'x-hub-signature-256': signDevelopmentInstagramMessagingWebhook(rawBody),
      }),
      rawBody,
    }),
    true,
  );
  assert.deepEqual(
    await developmentInstagramMessagingConnector.normalizeWebhook({
      headers: new Headers(),
      body: inbound,
    }),
    {
      deliveryId: 'instagram:instagram-account-1:message:instagram-message-1',
      eventType: 'instagram.message.received',
      occurredAt: '2026-06-01T12:00:00.000Z',
      resource: { type: 'instagram_account', providerId: 'instagram-account-1' },
      payload: {
        kind: 'messaging.inbound_message',
        channel: 'INSTAGRAM',
        providerConversationId: 'instagram-user-1',
        providerMessageId: 'instagram-message-1',
        body: 'Hello from Instagram',
        sentAt: '2026-06-01T12:00:00.000Z',
      },
    },
  );
  await developmentInstagramMessagingConnector.validateConnection({
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://instagram-messaging/preview',
  });
  assert.deepEqual(buildInstagramTextRequest({ recipientId: 'instagram-user-1', body: 'Reply' }), {
    recipient: { id: 'instagram-user-1' },
    message: { text: 'Reply' },
  });
  const request = {
    connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    providerConversationId: 'instagram-user-1',
    idempotencyKey: 'instagram-message-idempotency-key',
    body: 'Reply from the agent',
    attachments: [],
  };
  const first = await developmentInstagramMessagingConnector.sendMessage(request);
  const retry = await developmentInstagramMessagingConnector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  const registry = new ConnectorRegistry();
  registry.register(developmentInstagramMessagingConnector);
  assert.deepEqual(registry.keys(), ['development-instagram-messaging']);
});

void test('the Meta-shaped Messenger fixture verifies signatures and normalizes messages', async () => {
  const inbound = {
    object: 'page',
    entry: [
      {
        id: 'facebook-page-1',
        messaging: [
          {
            sender: { id: 'messenger-user-1' },
            recipient: { id: 'facebook-page-1' },
            timestamp: 1780315200000,
            message: { mid: 'messenger-message-1', text: 'Hello from Messenger' },
          },
        ],
      },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(inbound));
  assert.equal(
    await developmentMessengerPlatformConnector.verifyWebhook({
      headers: new Headers({
        'x-hub-signature-256': signDevelopmentMessengerPlatformWebhook(rawBody),
      }),
      rawBody,
    }),
    true,
  );
  assert.equal(
    await developmentMessengerPlatformConnector.verifyWebhook({
      headers: new Headers({ 'x-hub-signature-256': 'sha256=invalid' }),
      rawBody,
    }),
    false,
  );
  assert.deepEqual(
    await developmentMessengerPlatformConnector.normalizeWebhook({
      headers: new Headers(),
      body: inbound,
    }),
    {
      deliveryId: 'messenger:facebook-page-1:message:messenger-message-1',
      eventType: 'messenger.message.received',
      occurredAt: '2026-06-01T12:00:00.000Z',
      resource: { type: 'facebook_page', providerId: 'facebook-page-1' },
      payload: {
        kind: 'messaging.inbound_message',
        channel: 'MESSENGER',
        providerConversationId: 'messenger-user-1',
        providerMessageId: 'messenger-message-1',
        body: 'Hello from Messenger',
        sentAt: '2026-06-01T12:00:00.000Z',
      },
    },
  );
  await developmentMessengerPlatformConnector.validateConnection({
    settings: { allowDevelopmentFixture: true },
    secretReference: 'development://messenger-platform/preview',
  });
  await assert.rejects(
    developmentMessengerPlatformConnector.validateConnection({
      settings: { allowDevelopmentFixture: true },
      secretReference: 'development://instagram-messaging/preview',
    }),
  );
  assert.deepEqual(buildMessengerTextRequest({ recipientId: 'messenger-user-1', body: 'Reply' }), {
    recipient: { id: 'messenger-user-1' },
    messaging_type: 'RESPONSE',
    message: { text: 'Reply' },
  });
  const request = {
    connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    providerConversationId: 'messenger-user-1',
    idempotencyKey: 'messenger-message-idempotency-key',
    body: 'Reply from the agent',
    attachments: [],
  };
  const first = await developmentMessengerPlatformConnector.sendMessage(request);
  const retry = await developmentMessengerPlatformConnector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  assert.match(first.providerMessageId, /^development-messenger-/u);
  await assert.rejects(
    developmentMessengerPlatformConnector.sendMessage({
      ...request,
      attachments: [
        {
          storageKey: 'development/attachment-1',
          mediaType: 'IMAGE',
          contentType: 'image/png',
          fileName: 'attachment.png',
          byteSize: 1,
        },
      ],
    }),
    { code: 'UNSUPPORTED_OPERATION' },
  );
  const registry = new ConnectorRegistry();
  registry.register(developmentMessengerPlatformConnector);
  assert.deepEqual(registry.keys(), ['development-messenger-platform']);
});

void test('development channel emulators satisfy the common provider lifecycle contract', async () => {
  const rawBody = Buffer.from(JSON.stringify(envelope));
  const fixtures = [
    {
      connector: developmentWebChatConnector,
      reference: 'development://web-chat/preview',
      signature: signDevelopmentWebChatWebhook(rawBody),
      header: 'x-platform-development-signature',
    },
    {
      connector: developmentApiConnector,
      reference: 'development://api/preview',
      signature: signDevelopmentApiWebhook(rawBody),
      header: 'x-platform-development-api-signature',
    },
  ];
  for (const fixture of fixtures) {
    await fixture.connector.validateConnection({
      settings: { allowDevelopmentFixture: true },
      secretReference: fixture.reference,
    });
    assert.equal(
      await fixture.connector.verifyWebhook({
        headers: new Headers({ [fixture.header]: fixture.signature }),
        rawBody,
      }),
      true,
    );
    assert.equal(await fixture.connector.verifyWebhook({ headers: new Headers(), rawBody }), false);
    assert.deepEqual(
      await fixture.connector.normalizeWebhook({ headers: new Headers(), body: envelope }),
      envelope,
    );
    const assets = await fixture.connector.discoverAssets?.({
      connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
      settings: { allowDevelopmentFixture: true },
      secretReference: fixture.reference,
    });
    assert.equal(assets?.length, 1);
    if (!fixture.connector.sync) assert.fail('Fixture must support synchronization');
    const sync = await fixture.connector.sync({
      connectionId: 'aaaaaaaa-0000-0000-0000-000000000001',
      kind: 'RECONCILIATION',
      cursor: { highWaterMark: '2026-09-29T00:00:00.000Z' },
      settings: { allowDevelopmentFixture: true },
      secretReference: fixture.reference,
    });
    assert.equal(sync.hasMore, false);
    assert.equal(sync.cursor.completed, true);
  }
});
