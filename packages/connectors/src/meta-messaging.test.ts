import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ConnectorError, ConnectorRegistry } from './index.js';
import { createInstagramMessagingConnector } from './instagram-messaging.js';
import { createMessengerPlatformConnector } from './messenger-platform.js';
import { createEnvSecretResolver } from './secret-resolver.js';

/**
 * Contract tests against recorded-shape fixtures.
 *
 * The request/response/webhook shapes below follow Meta's documented
 * Instagram Messaging and Messenger Platform payloads, but they are
 * synthetic shape fixtures built for CI — NOT captured production traffic
 * and NOT staging certification. No real Meta credentials exist in this
 * environment; live proof remains owed before any production claim
 * (workstream 7).
 */

const bundle = {
  accessToken: 'test-access-token-value',
  appSecret: 'test-app-secret-value',
  verifyToken: 'test-verify-token-value',
};
const environment = {
  PLATFORM_SECRET_INSTAGRAM_TENANT_A: JSON.stringify(bundle),
  PLATFORM_SECRET_MESSENGER_TENANT_A: JSON.stringify(bundle),
};
const connectionId = '11111111-1111-4111-8111-111111111111';

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown> | undefined;
}

function stubTransport(respond: (request: RecordedRequest) => Response): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchStub = ((url: string | URL | Request, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    };
    requests.push(request);
    return Promise.resolve(respond(request));
  }) as typeof fetch;
  return { fetch: fetchStub, requests };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// Shape fixture: documented Meta Send API success response.
const sendSuccessShape = { recipient_id: '987654321', message_id: 'mid.shape-fixture-1' };

const instagramSettings = { instagramAccountId: '17841400008460056' };
const instagramSecret = 'secret://env/instagram/tenant-a';
const messengerSettings = { pageId: '123456789012345' };
const messengerSecret = 'secret://env/messenger/tenant-a';

function instagramWith(transport: typeof fetch) {
  return createInstagramMessagingConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
  });
}

function messengerWith(transport: typeof fetch) {
  return createMessengerPlatformConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
  });
}

void test('instagram sendMessage posts text to the IG account messages edge', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const result = await instagramWith(transport).sendMessage({
    connectionId,
    providerConversationId: '987654321',
    idempotencyKey: 'outbound-1',
    body: 'Hello from the platform',
    attachments: [],
    settings: instagramSettings,
    secretReference: instagramSecret,
  });
  assert.equal(result.providerMessageId, 'mid.shape-fixture-1');
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://graph.facebook.com/v21.0/17841400008460056/messages');
  assert.equal(request.authorization, `Bearer ${bundle.accessToken}`);
  assert.deepEqual(request.body, {
    recipient: { id: '987654321' },
    message: { text: 'Hello from the platform' },
  });
});

void test('messenger send_text action carries messaging_type and metadata hash', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const result = await messengerWith(transport).executeAction?.({
    connectionId,
    actionType: 'messenger.message.send_text',
    idempotencyKey: 'action-1',
    input: { recipientId: '987654321', body: 'Hi there' },
    settings: messengerSettings,
    secretReference: messengerSecret,
  });
  assert.equal(result?.providerActionId, 'mid.shape-fixture-1');
  const body = requests[0]?.body;
  assert.ok(body);
  assert.equal(requests[0]?.url, 'https://graph.facebook.com/v21.0/123456789012345/messages');
  assert.equal(body['messaging_type'], 'RESPONSE');
  const message = body['message'] as Record<string, unknown>;
  assert.equal(message['text'], 'Hi there');
  assert.match(String(message['metadata']), /^platform:[0-9a-f]{64}$/u);
});

void test('attachment actions send typed HTTPS attachments; bad shapes never call out', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  await instagramWith(transport).executeAction?.({
    connectionId,
    actionType: 'instagram.message.send_attachment',
    idempotencyKey: 'action-2',
    input: {
      recipientId: '987654321',
      attachmentType: 'image',
      url: 'https://cdn.example.com/photo.jpg',
    },
    settings: instagramSettings,
    secretReference: instagramSecret,
  });
  assert.deepEqual(requests[0]?.body?.['message'], {
    attachment: { type: 'image', payload: { url: 'https://cdn.example.com/photo.jpg' } },
  });
  // Instagram does not accept file attachments; HTTP URLs are refused.
  await assert.rejects(
    instagramWith(transport).executeAction?.({
      connectionId,
      actionType: 'instagram.message.send_attachment',
      idempotencyKey: 'action-3',
      input: { recipientId: '987654321', attachmentType: 'file', url: 'https://x.example.com/a' },
      settings: instagramSettings,
      secretReference: instagramSecret,
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    messengerWith(transport).executeAction?.({
      connectionId,
      actionType: 'messenger.message.send_attachment',
      idempotencyKey: 'action-4',
      input: { recipientId: '987654321', attachmentType: 'file', url: 'http://x.example.com/a' },
      settings: messengerSettings,
      secretReference: messengerSecret,
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  assert.equal(requests.length, 1);
});

void test('raw tokens and development references are rejected before any call', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  for (const secretReference of ['raw-token-value', 'development://instagram-messaging/x']) {
    await assert.rejects(
      instagramWith(transport).sendMessage({
        connectionId,
        providerConversationId: '987654321',
        idempotencyKey: 'outbound-raw',
        body: 'Hi',
        attachments: [],
        settings: instagramSettings,
        secretReference,
      }),
    );
  }
  assert.equal(requests.length, 0);
});

void test('provider errors map to bounded codes without raw detail', async () => {
  const cases: [number, unknown, string, boolean][] = [
    [429, { error: { code: 613, message: 'raw rate detail' } }, 'RATE_LIMITED', true],
    [400, { error: { code: 190, message: 'raw auth detail' } }, 'AUTHENTICATION_FAILED', false],
    [400, { error: { code: 100, message: 'raw invalid detail' } }, 'INVALID_REQUEST', false],
    [503, { error: { code: 2, message: 'raw outage detail' } }, 'PROVIDER_UNAVAILABLE', true],
  ];
  for (const [status, body, code, retryable] of cases) {
    const { fetch: transport } = stubTransport(() =>
      jsonResponse(body, status, status === 429 ? { 'retry-after': '120' } : {}),
    );
    await assert.rejects(
      messengerWith(transport).sendMessage({
        connectionId,
        providerConversationId: '987654321',
        idempotencyKey: `outbound-${String(status)}-${code}`,
        body: 'Hi',
        attachments: [],
        settings: messengerSettings,
        secretReference: messengerSecret,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ConnectorError);
        assert.equal(error.code, code);
        assert.equal(error.retryable, retryable);
        assert.ok(!error.message.includes('raw'));
        if (code === 'RATE_LIMITED') assert.equal(error.retryAfterSeconds, 120);
        return true;
      },
    );
  }
});

void test('validate/health/discover read the configured asset and reject mismatches', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({ id: '17841400008460056', username: 'shop.example', name: 'Shop' }),
  );
  const connector = instagramWith(transport);
  await connector.validateConnection({
    settings: instagramSettings,
    secretReference: instagramSecret,
  });
  const assets = await connector.discoverAssets?.({
    connectionId,
    settings: instagramSettings,
    secretReference: instagramSecret,
  });
  assert.equal(
    requests[0]?.url,
    'https://graph.facebook.com/v21.0/17841400008460056?fields=id,username,name',
  );
  assert.deepEqual(assets, [
    {
      assetType: 'instagram_account',
      providerId: '17841400008460056',
      name: 'Shop',
      state: 'ACTIVE',
      attributes: { username: 'shop.example' },
    },
  ]);
  const { fetch: mismatch } = stubTransport(() => jsonResponse({ id: '999999999999999' }));
  await assert.rejects(
    instagramWith(mismatch).validateConnection({
      settings: instagramSettings,
      secretReference: instagramSecret,
    }),
    (error: unknown) => error instanceof ConnectorError && error.code === 'AUTHENTICATION_FAILED',
  );
});

// Shape fixture: documented Messenger webhook batch (message + delivery of
// two mids + echo + read watermark in one delivery).
const messengerBatch = {
  object: 'page',
  entry: [
    {
      id: '123456789012345',
      time: 1_735_000_000_000,
      messaging: [
        {
          sender: { id: '987654321' },
          recipient: { id: '123456789012345' },
          timestamp: 1_735_000_000_000,
          message: { mid: 'mid.in-1', text: 'Is this available?' },
        },
        {
          sender: { id: '987654321' },
          recipient: { id: '123456789012345' },
          timestamp: 1_735_000_001_000,
          delivery: { mids: ['mid.out-1', 'mid.out-2'], watermark: 1_735_000_001_000 },
        },
        {
          sender: { id: '123456789012345' },
          recipient: { id: '987654321' },
          timestamp: 1_735_000_002_000,
          message: { mid: 'mid.echo-1', text: 'our own send', is_echo: true },
        },
        {
          sender: { id: '987654321' },
          recipient: { id: '123456789012345' },
          timestamp: 1_735_000_003_000,
          read: { watermark: 1_735_000_003_000 },
        },
      ],
    },
  ],
};

void test('messenger webhook fans out per actionable event, skipping echo/read', async () => {
  const { fetch: transport } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = messengerWith(transport);
  const identified = connector.identifyWebhooks?.({
    headers: new Headers(),
    body: messengerBatch,
  });
  assert.deepEqual(identified, [
    {
      deliveryId: 'messenger:123456789012345:message:mid.in-1',
      eventType: 'messenger.message.received',
    },
    {
      deliveryId: 'messenger:123456789012345:delivery:mid.out-1',
      eventType: 'messenger.message.delivered',
    },
    {
      deliveryId: 'messenger:123456789012345:delivery:mid.out-2',
      eventType: 'messenger.message.delivered',
    },
  ]);
  const envelopes = await connector.normalizeWebhooks?.({
    headers: new Headers(),
    body: messengerBatch,
  });
  assert.ok(envelopes);
  assert.equal(envelopes.length, 3);
  assert.deepEqual(envelopes[0]?.payload, {
    kind: 'messaging.inbound_message',
    channel: 'MESSENGER',
    providerConversationId: '987654321',
    providerMessageId: 'mid.in-1',
    body: 'Is this available?',
    sentAt: new Date(1_735_000_000_000).toISOString(),
  });
  assert.deepEqual(envelopes[1]?.payload, {
    kind: 'messaging.delivery_receipt',
    providerMessageId: 'mid.out-1',
    status: 'DELIVERED',
    occurredAt: new Date(1_735_000_001_000).toISOString(),
  });
});

void test('instagram webhook normalizes attachment markers and postbacks', async () => {
  const { fetch: transport } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = instagramWith(transport);
  const envelopes = await connector.normalizeWebhooks?.({
    headers: new Headers(),
    body: {
      object: 'instagram',
      entry: [
        {
          id: '17841400008460056',
          messaging: [
            {
              sender: { id: '987654321' },
              recipient: { id: '17841400008460056' },
              timestamp: 1_735_000_000_000,
              message: {
                mid: 'mid.ig-1',
                attachments: [{ type: 'image', payload: { url: 'https://cdn.example.com/x.jpg' } }],
              },
            },
            {
              sender: { id: '987654321' },
              recipient: { id: '17841400008460056' },
              timestamp: 1_735_000_001_000,
              postback: { mid: 'mid.ig-2', title: 'Get started', payload: 'GET_STARTED' },
            },
          ],
        },
      ],
    },
  });
  assert.ok(envelopes);
  assert.equal(envelopes.length, 2);
  assert.equal((envelopes[0]?.payload as { body?: string }).body, '[instagram image attachment]');
  assert.equal((envelopes[1]?.payload as { body?: string }).body, 'Get started');
  assert.equal((envelopes[0]?.payload as { channel?: string }).channel, 'INSTAGRAM');
});

void test('verified delivery with no actionable event fans out to zero', async () => {
  const { fetch: transport } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = messengerWith(transport);
  const body = {
    object: 'page',
    entry: [
      {
        id: '123456789012345',
        messaging: [
          {
            sender: { id: '987654321' },
            recipient: { id: '123456789012345' },
            timestamp: 1_735_000_000_000,
            read: { watermark: 1_735_000_000_000 },
          },
        ],
      },
    ],
  };
  assert.deepEqual(connector.identifyWebhooks?.({ headers: new Headers(), body }), []);
  assert.deepEqual(await connector.normalizeWebhooks?.({ headers: new Headers(), body }), []);
  // The single-event contract still refuses it.
  assert.throws(() => connector.identifyWebhook({ headers: new Headers(), body }));
});

void test('webhook signature and challenge use the per-connection bundle', async () => {
  const { fetch: transport } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = instagramWith(transport);
  const rawBody = Buffer.from(JSON.stringify(messengerBatch));
  const signature = `sha256=${createHmac('sha256', bundle.appSecret).update(rawBody).digest('hex')}`;
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers({ 'x-hub-signature-256': signature }),
      rawBody,
      settings: instagramSettings,
      secretReference: instagramSecret,
    }),
    true,
  );
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers({ 'x-hub-signature-256': 'sha256=deadbeef' }),
      rawBody,
      settings: instagramSettings,
      secretReference: instagramSecret,
    }),
    false,
  );
  // No reference / unresolvable reference fails closed.
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers({ 'x-hub-signature-256': signature }),
      rawBody,
      settings: instagramSettings,
    }),
    false,
  );
  assert.equal(
    await connector.verifyWebhookChallenge?.({
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': bundle.verifyToken,
        'hub.challenge': 'challenge-123',
      },
      settings: instagramSettings,
      secretReference: instagramSecret,
    }),
    'challenge-123',
  );
  assert.equal(
    await connector.verifyWebhookChallenge?.({
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': 'wrong-token',
        'hub.challenge': 'challenge-123',
      },
      settings: instagramSettings,
      secretReference: instagramSecret,
    }),
    null,
  );
});

void test('both adapters register under real keys with typed action allowlists', () => {
  const { fetch: transport } = stubTransport(() => jsonResponse(sendSuccessShape));
  const registry = new ConnectorRegistry();
  registry.register(instagramWith(transport));
  registry.register(messengerWith(transport));
  assert.deepEqual(registry.keys(), ['instagram-messaging', 'messenger-platform']);
  assert.deepEqual(instagramWith(transport).supportedActionTypes, [
    'instagram.message.send_text',
    'instagram.message.send_attachment',
  ]);
  assert.deepEqual(messengerWith(transport).supportedActionTypes, [
    'messenger.message.send_text',
    'messenger.message.send_attachment',
  ]);
});
