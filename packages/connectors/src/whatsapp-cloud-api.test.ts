import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ConnectorError } from './index.js';
import { createEnvSecretResolver } from './secret-resolver.js';
import { createWhatsAppCloudApiConnector } from './whatsapp-cloud-api.js';

/**
 * Contract tests against recorded-shape fixtures.
 *
 * The request/response/webhook shapes below follow Meta's documented
 * WhatsApp Cloud API payloads, but they are synthetic shape fixtures built
 * for CI — NOT captured production traffic and NOT staging certification.
 * No real Meta credentials exist in this environment; live proof remains
 * owed before any production claim (workstream 7).
 */

const bundle = {
  accessToken: 'test-access-token-value',
  appSecret: 'test-app-secret-value',
  verifyToken: 'test-verify-token-value',
};
const environment = {
  PLATFORM_SECRET_WHATSAPP_TENANT_A: JSON.stringify(bundle),
  PLATFORM_SECRET_WHATSAPP_TENANT_A__V2: JSON.stringify({
    ...bundle,
    accessToken: 'rotated-access-token-value',
  }),
};
const secretReference = 'secret://env/whatsapp/tenant-a';
const settings = { phoneNumberId: '123456789012345', whatsappBusinessAccountId: '987654321098765' };
const connectionId = '11111111-1111-4111-8111-111111111111';

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown> | undefined;
}

function stubTransport(respond: (request: RecordedRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const request: RecordedRequest = {
      url: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    };
    requests.push(request);
    return respond(request);
  }) as typeof fetch;
  return { fetch: fetchStub, requests };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// Shape fixture: documented Meta send-message success response.
const sendSuccessShape = {
  messaging_product: 'whatsapp',
  contacts: [{ input: '201012345678', wa_id: '201012345678' }],
  messages: [{ id: 'wamid.HBgMMjAxMDEyMzQ1Njc4FQIAERgS(shape-fixture)' }],
};

function connectorWith(transport: typeof fetch, now?: () => Date) {
  return createWhatsAppCloudApiConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
    ...(now ? { now } : {}),
  });
}

void test('sendMessage posts a text message with the resolved per-connection token', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = connectorWith(transport);
  const result = await connector.sendMessage({
    connectionId,
    providerConversationId: '+201012345678',
    idempotencyKey: 'outbound-message-1',
    body: 'Hello from the platform',
    attachments: [],
    settings,
    secretReference,
  });
  assert.equal(result.providerMessageId, sendSuccessShape.messages[0]?.id);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://graph.facebook.com/v21.0/123456789012345/messages');
  assert.equal(request.authorization, 'Bearer test-access-token-value');
  const body = request.body;
  assert.ok(body);
  assert.equal(body['messaging_product'], 'whatsapp');
  assert.equal(body['to'], '201012345678');
  assert.deepEqual(body['text'], { body: 'Hello from the platform' });
  assert.match(String(body['biz_opaque_callback_data']), /^platform:[0-9a-f]{64}$/u);
});

void test('rotated versioned reference resolves the rotated token', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = connectorWith(transport);
  await connector.sendMessage({
    connectionId,
    providerConversationId: '201012345678',
    idempotencyKey: 'outbound-message-2',
    body: 'Rotated',
    attachments: [],
    settings,
    secretReference: `${secretReference}@v2`,
  });
  assert.equal(requests[0]?.authorization, 'Bearer rotated-access-token-value');
});

void test('missing secret fails closed before any provider call', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = connectorWith(transport);
  await assert.rejects(
    connector.sendMessage({
      connectionId,
      providerConversationId: '201012345678',
      idempotencyKey: 'outbound-message-3',
      body: 'No secret',
      attachments: [],
      settings,
      secretReference: 'secret://env/whatsapp/missing-tenant',
    }),
    /SECRET_NOT_FOUND/u,
  );
  assert.equal(requests.length, 0);
});

void test('a raw token stored as the reference is rejected, never sent', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = connectorWith(transport);
  await assert.rejects(
    connector.sendMessage({
      connectionId,
      providerConversationId: '201012345678',
      idempotencyKey: 'outbound-message-4',
      body: 'Raw token',
      attachments: [],
      settings,
      secretReference: 'EAAB-raw-token-looking-value',
    }),
    /INVALID_REFERENCE/u,
  );
  assert.equal(requests.length, 0);
});

void test('template and media provider actions build documented payload shapes', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(sendSuccessShape));
  const connector = connectorWith(transport);
  const template = await connector.executeAction?.({
    connectionId,
    actionType: 'whatsapp.message.send_template',
    idempotencyKey: 'provider-action-1',
    input: {
      to: '+201012345678',
      templateName: 'order_update',
      languageCode: 'ar_EG',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'A-100' }] }],
    },
    settings,
    secretReference,
  });
  assert.equal(template?.providerActionId, sendSuccessShape.messages[0]?.id);
  assert.deepEqual(requests[0]?.body?.['template'], {
    name: 'order_update',
    language: { code: 'ar_EG' },
    components: [{ type: 'body', parameters: [{ type: 'text', text: 'A-100' }] }],
  });

  await connector.executeAction?.({
    connectionId,
    actionType: 'whatsapp.message.send_media',
    idempotencyKey: 'provider-action-2',
    input: {
      to: '201012345678',
      mediaType: 'document',
      link: 'https://example.com/invoice.pdf',
      filename: 'invoice.pdf',
      caption: 'Your invoice',
    },
    settings,
    secretReference,
  });
  assert.deepEqual(requests[1]?.body?.['document'], {
    link: 'https://example.com/invoice.pdf',
    caption: 'Your invoice',
    filename: 'invoice.pdf',
  });

  await assert.rejects(
    connector.executeAction?.({
      connectionId,
      actionType: 'whatsapp.message.send_media',
      idempotencyKey: 'provider-action-3',
      input: { to: '201012345678', mediaType: 'image', link: 'http://example.com/x.png' },
      settings,
      secretReference,
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    connector.executeAction?.({
      connectionId,
      actionType: 'whatsapp.unknown',
      idempotencyKey: 'provider-action-4',
      input: {},
      settings,
      secretReference,
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'UNSUPPORTED_OPERATION',
  );
});

void test('provider errors normalize to bounded codes without provider detail', async () => {
  const cases: Array<{
    status: number;
    body: unknown;
    headers?: Record<string, string>;
    code: string;
    retryable: boolean;
    retryAfterSeconds?: number | null;
  }> = [
    // Shape fixture: documented Meta error envelope.
    {
      status: 401,
      body: { error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 } },
      code: 'AUTHENTICATION_FAILED',
      retryable: false,
    },
    {
      status: 429,
      body: { error: { message: 'Rate limit hit', type: 'OAuthException', code: 130429 } },
      headers: { 'retry-after': '120' },
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterSeconds: 120,
    },
    {
      status: 400,
      body: { error: { message: 'Template does not exist', type: 'OAuthException', code: 132001 } },
      code: 'INVALID_REQUEST',
      retryable: false,
    },
    {
      status: 500,
      body: { error: { message: 'Internal error', code: 1 } },
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    },
  ];
  for (const fixture of cases) {
    const { fetch: transport } = stubTransport(() =>
      jsonResponse(fixture.body, fixture.status, fixture.headers),
    );
    const connector = connectorWith(transport);
    await assert.rejects(
      connector.sendMessage({
        connectionId,
        providerConversationId: '201012345678',
        idempotencyKey: 'outbound-error',
        body: 'Boom',
        attachments: [],
        settings,
        secretReference,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ConnectorError);
        assert.equal(error.code, fixture.code);
        assert.equal(error.retryable, fixture.retryable);
        if (fixture.retryAfterSeconds !== undefined) {
          assert.equal(error.retryAfterSeconds, fixture.retryAfterSeconds);
        }
        assert.ok(!error.message.includes('OAuth'));
        assert.ok(!error.message.includes('test-access-token'));
        return true;
      },
    );
  }
});

void test('network failure maps to retryable PROVIDER_UNAVAILABLE', async () => {
  const connector = connectorWith((() =>
    Promise.reject(new Error('socket reset'))) as typeof fetch);
  await assert.rejects(
    connector.sendMessage({
      connectionId,
      providerConversationId: '201012345678',
      idempotencyKey: 'outbound-network',
      body: 'Boom',
      attachments: [],
      settings,
      secretReference,
    }),
    (error: unknown) =>
      error instanceof ConnectorError && error.code === 'PROVIDER_UNAVAILABLE' && error.retryable,
  );
});

void test('validateConnection and discoverAssets read the configured phone number', async () => {
  // Shape fixture: documented Meta phone-number node response.
  const phoneShape = {
    id: '123456789012345',
    display_phone_number: '+20 101 234 5678',
    verified_name: 'Example Store',
    quality_rating: 'GREEN',
  };
  const { fetch: transport, requests } = stubTransport(() => jsonResponse(phoneShape));
  const connector = connectorWith(transport);
  await connector.validateConnection({ settings, secretReference });
  const assets = await connector.discoverAssets?.({ connectionId, settings, secretReference });
  assert.equal(requests[0]?.method, 'GET');
  assert.match(requests[0]?.url ?? '', /\/v21\.0\/123456789012345\?fields=/u);
  assert.deepEqual(
    assets?.map((asset) => asset.assetType),
    ['whatsapp_phone_number', 'whatsapp_business_account'],
  );

  const mismatched = connectorWith(
    stubTransport(() => jsonResponse({ ...phoneShape, id: '999999999999999' })).fetch,
  );
  await assert.rejects(
    mismatched.validateConnection({ settings, secretReference }),
    (error: unknown) => error instanceof ConnectorError && error.code === 'AUTHENTICATION_FAILED',
  );
});

// Shape fixture: documented Meta inbound-message webhook envelope.
function inboundWebhookShape(timestampSeconds: number): Record<string, unknown> {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '987654321098765',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '201012345678',
                phone_number_id: '123456789012345',
              },
              contacts: [{ profile: { name: 'Shape Fixture' }, wa_id: '201098765432' }],
              messages: [
                {
                  from: '201098765432',
                  id: 'wamid.inbound-shape-fixture',
                  timestamp: String(timestampSeconds),
                  type: 'text',
                  text: { body: 'مرحبا' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function sign(rawBody: Uint8Array, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

void test('webhook signature verifies with the per-connection app secret only', async () => {
  const connector = connectorWith(stubTransport(() => jsonResponse({})).fetch);
  const rawBody = Buffer.from(JSON.stringify(inboundWebhookShape(1_700_000_000)));
  const valid = new Headers({ 'x-hub-signature-256': sign(rawBody, bundle.appSecret) });
  assert.equal(
    await connector.verifyWebhook({ headers: valid, rawBody, settings, secretReference }),
    true,
  );
  const wrongSecret = new Headers({
    'x-hub-signature-256': sign(rawBody, 'some-other-connections-secret'),
  });
  assert.equal(
    await connector.verifyWebhook({ headers: wrongSecret, rawBody, settings, secretReference }),
    false,
  );
  const tampered = Buffer.from(JSON.stringify(inboundWebhookShape(1_700_000_001)));
  assert.equal(
    await connector.verifyWebhook({ headers: valid, rawBody: tampered, settings, secretReference }),
    false,
  );
  assert.equal(
    await connector.verifyWebhook({ headers: new Headers(), rawBody, settings, secretReference }),
    false,
  );
  // No per-connection reference: fail closed, never a fixture/global secret.
  assert.equal(await connector.verifyWebhook({ headers: valid, rawBody }), false);
  assert.equal(
    await connector.verifyWebhook({
      headers: valid,
      rawBody,
      settings,
      secretReference: 'secret://env/whatsapp/missing-tenant',
    }),
    false,
  );
});

void test('optional replay window rejects stale and future payload timestamps', async () => {
  const nowSeconds = 1_700_000_000;
  const connector = connectorWith(
    stubTransport(() => jsonResponse({})).fetch,
    () => new Date(nowSeconds * 1_000),
  );
  const boundedSettings = { ...settings, webhookTimestampToleranceSeconds: 300 };
  for (const [timestamp, expected] of [
    [nowSeconds - 60, true],
    [nowSeconds - 3_600, false],
    [nowSeconds + 3_600, false],
  ] as const) {
    const rawBody = Buffer.from(JSON.stringify(inboundWebhookShape(timestamp)));
    const headers = new Headers({ 'x-hub-signature-256': sign(rawBody, bundle.appSecret) });
    assert.equal(
      await connector.verifyWebhook({
        headers,
        rawBody,
        settings: boundedSettings,
        secretReference,
      }),
      expected,
      `timestamp ${String(timestamp)}`,
    );
    // Without the operator-configured window, signature + dedupe govern:
    // Meta retries deliveries for days, so age alone does not reject.
    assert.equal(
      await connector.verifyWebhook({ headers, rawBody, settings, secretReference }),
      true,
    );
  }
});

void test('hub.challenge handshake requires the per-connection verify token', async () => {
  const connector = connectorWith(stubTransport(() => jsonResponse({})).fetch);
  const query = {
    'hub.mode': 'subscribe',
    'hub.verify_token': bundle.verifyToken,
    'hub.challenge': 'challenge-value-123',
  };
  assert.equal(
    await connector.verifyWebhookChallenge?.({ query, settings, secretReference }),
    'challenge-value-123',
  );
  assert.equal(
    await connector.verifyWebhookChallenge?.({
      query: { ...query, 'hub.verify_token': 'wrong-token' },
      settings,
      secretReference,
    }),
    null,
  );
  assert.equal(await connector.verifyWebhookChallenge?.({ query, settings }), null);
});

void test('inbound and delivery-receipt webhooks normalize to canonical shapes', async () => {
  const connector = connectorWith(stubTransport(() => jsonResponse({})).fetch);
  const inbound = await connector.normalizeWebhook({
    headers: new Headers(),
    body: inboundWebhookShape(1_700_000_000),
  });
  assert.equal(inbound.eventType, 'whatsapp.message.received');
  assert.deepEqual(inbound.payload, {
    kind: 'messaging.inbound_message',
    channel: 'WHATSAPP',
    providerConversationId: '201098765432',
    providerMessageId: 'wamid.inbound-shape-fixture',
    body: 'مرحبا',
    sentAt: '2023-11-14T22:13:20.000Z',
  });
  assert.equal(inbound.resource.providerId, '123456789012345');

  // Shape fixture: documented Meta status webhook envelope.
  const receipt = await connector.normalizeWebhook({
    headers: new Headers(),
    body: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '987654321098765',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '123456789012345' },
                statuses: [
                  {
                    id: 'wamid.outbound-shape-fixture',
                    status: 'failed',
                    timestamp: '1700000060',
                    recipient_id: '201098765432',
                    errors: [{ code: 131047, title: 'Re-engagement message' }],
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  });
  assert.equal(receipt.eventType, 'whatsapp.message.status');
  assert.equal(receipt.payload['kind'], 'messaging.delivery_receipt');
  assert.equal(receipt.payload['status'], 'FAILED');
  assert.match(String(receipt.payload['error']), /131047/u);
});

void test('multi-event delivery fans out one envelope per actionable event', async () => {
  const connector = connectorWith(stubTransport(() => jsonResponse({})).fetch);
  // Synthetic shape fixture: batched messages + statuses across entries,
  // a duplicate message, an unknown status and a non-messages change.
  const message = (id: string, body: string) => ({
    from: '201098765432',
    id,
    timestamp: '1700000000',
    type: 'text',
    text: { body },
  });
  const body = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '987654321098765',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: '123456789012345' },
              messages: [
                message('wamid.1', 'one'),
                message('wamid.2', 'two'),
                message('wamid.1', 'one'),
              ],
              statuses: [
                { id: 'wamid.out-1', status: 'delivered', timestamp: '1700000060' },
                { id: 'wamid.out-2', status: 'read', timestamp: '1700000120' },
                { id: 'wamid.out-3', status: 'unknown-state', timestamp: '1700000180' },
              ],
            },
          },
          { field: 'account_update', value: {} },
        ],
      },
      {
        id: '987654321098766',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: '123456789012346' },
              messages: [message('wamid.3', 'three')],
            },
          },
        ],
      },
    ],
  };
  const envelopes = await connector.normalizeWebhooks?.({ headers: new Headers(), body });
  assert.deepEqual(
    envelopes?.map((envelope) => envelope.deliveryId),
    [
      'whatsapp:987654321098765:message:wamid.1',
      'whatsapp:987654321098765:message:wamid.2',
      'whatsapp:987654321098765:status:wamid.out-1:delivered',
      'whatsapp:987654321098765:status:wamid.out-2:read',
      'whatsapp:987654321098766:message:wamid.3',
    ],
  );
  assert.deepEqual(
    connector.identifyWebhooks?.({ headers: new Headers(), body }).map((entry) => entry.deliveryId),
    envelopes.map((envelope) => envelope.deliveryId),
  );
  // Single-event contract keeps returning the first actionable event.
  const first = await connector.normalizeWebhook({ headers: new Headers(), body });
  assert.equal(first.deliveryId, 'whatsapp:987654321098765:message:wamid.1');

  // Verified delivery with no actionable event fans out to zero rows.
  const empty = {
    object: 'whatsapp_business_account',
    entry: [{ id: '987654321098765', changes: [{ field: 'account_update', value: {} }] }],
  };
  assert.deepEqual(connector.identifyWebhooks({ headers: new Headers(), body: empty }), []);
  assert.deepEqual(
    await connector.normalizeWebhooks?.({ headers: new Headers(), body: empty }),
    [],
  );
});
