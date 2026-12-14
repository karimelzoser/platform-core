import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createEmailConnector } from './email.js';
import { createGenericApiConnector } from './generic-api.js';
import { ConnectorError, ConnectorRegistry } from './index.js';
import { createEnvSecretResolver } from './secret-resolver.js';
import { createWebChatConnector, issueWebChatSessionToken } from './web-chat.js';

/**
 * Contract tests against synthetic shape fixtures (workstream 7, third
 * increment). The Email/generic-API request, response and webhook shapes
 * are the documented generic shapes in `email.ts` / `generic-api.ts`, and
 * the Web Chat shapes are the documented widget contract in `web-chat.ts`.
 * They are synthetic fixtures built for CI — NOT captured production
 * traffic and NOT staging certification. No real provider credentials
 * exist in this environment; live proof remains owed.
 */

const emailBundle = { apiKey: 'test-email-api-key', webhookSecret: 'test-email-webhook-secret' };
const webChatBundle = { sessionSigningSecret: 'test-web-chat-signing-secret-value' };
const apiBundle = { apiKey: 'test-api-key', webhookSecret: 'test-api-webhook-secret' };
const environment = {
  PLATFORM_SECRET_EMAIL_TENANT_A: JSON.stringify(emailBundle),
  PLATFORM_SECRET_WEB_CHAT_TENANT_A: JSON.stringify(webChatBundle),
  PLATFORM_SECRET_API_TENANT_A: JSON.stringify(apiBundle),
};
const connectionId = '11111111-1111-4111-8111-111111111111';
const nowSeconds = 1_700_000_000;
const now = (): Date => new Date(nowSeconds * 1_000);

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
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
      headers: new Headers(init?.headers),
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

function signedHeader(secret: string, rawBody: Uint8Array, timestamp = nowSeconds): string {
  const signature = createHmac('sha256', secret)
    .update(`${String(timestamp)}.`)
    .update(rawBody)
    .digest('hex');
  return `t=${String(timestamp)},v1=${signature}`;
}

// --- Email ---------------------------------------------------------------

const emailSettings = {
  fromAddress: 'support@example.com',
  fromName: 'Example Support',
  defaultSubject: 'Re: your message',
};
const emailSecret = 'secret://env/email/tenant-a';

function emailWith(transport: typeof fetch) {
  return createEmailConnector({
    secretResolver: createEnvSecretResolver(environment),
    providerBaseUrl: 'https://api.email-provider.example',
    fetch: transport,
    now,
  });
}

void test('email sendMessage posts text via the generic provider API shape', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse({ id: 'eml-1' }));
  const result = await emailWith(transport).sendMessage({
    connectionId,
    providerConversationId: 'customer@example.net',
    idempotencyKey: 'outbound-1',
    body: 'Hello from the platform',
    attachments: [],
    settings: emailSettings,
    secretReference: emailSecret,
  });
  assert.equal(result.providerMessageId, 'eml-1');
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.email-provider.example/v1/messages');
  assert.equal(request.headers.get('authorization'), `Bearer ${emailBundle.apiKey}`);
  assert.ok(request.headers.get('idempotency-key'));
  assert.deepEqual(request.body?.['from'], {
    email: 'support@example.com',
    name: 'Example Support',
  });
  assert.deepEqual(request.body['to'], [{ email: 'customer@example.net' }]);
  assert.equal(request.body['subject'], 'Re: your message');
  assert.equal(request.body['text'], 'Hello from the platform');
});

void test('email.message.send action carries subject, text and html', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse({ message_id: 'eml-2' }));
  const result = await emailWith(transport).executeAction?.({
    connectionId,
    actionType: 'email.message.send',
    idempotencyKey: 'action-1',
    input: {
      to: 'customer@example.net',
      subject: 'Your order',
      text: 'Plain version',
      html: '<p>Rich version</p>',
    },
    settings: emailSettings,
    secretReference: emailSecret,
  });
  assert.equal(result?.providerActionId, 'eml-2');
  assert.equal(requests[0]?.body?.['html'], '<p>Rich version</p>');
  await assert.rejects(
    emailWith(transport).executeAction?.({
      connectionId,
      actionType: 'email.message.send',
      idempotencyKey: 'action-2',
      input: { to: 'not-an-email', subject: 'x', text: 'y' },
      settings: emailSettings,
      secretReference: emailSecret,
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
});

void test('email provider errors map to bounded codes without raw detail', async () => {
  for (const [status, code, retryable] of [
    [401, 'AUTHENTICATION_FAILED', false],
    [422, 'INVALID_REQUEST', false],
    [429, 'RATE_LIMITED', true],
    [503, 'PROVIDER_UNAVAILABLE', true],
  ] as const) {
    const { fetch: transport } = stubTransport(() =>
      jsonResponse({ error: { message: 'raw provider detail with test-email-api-key' } }, status, {
        'retry-after': '30',
      }),
    );
    await assert.rejects(
      emailWith(transport).sendMessage({
        connectionId,
        providerConversationId: 'customer@example.net',
        idempotencyKey: 'outbound-err',
        body: 'Boom',
        attachments: [],
        settings: emailSettings,
        secretReference: emailSecret,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ConnectorError);
        assert.equal(error.code, code);
        assert.equal(error.retryable, retryable);
        assert.ok(!error.message.includes('raw provider detail'));
        assert.ok(!error.message.includes(emailBundle.apiKey));
        return true;
      },
    );
  }
});

void test('email webhook verifies signature/timestamp and fans out a batch', async () => {
  const connector = emailWith(stubTransport(() => jsonResponse({})).fetch);
  const body = {
    events: [
      {
        id: 'evt-1',
        event: 'email.received',
        message: {
          id: 'msg-1',
          from: 'customer@example.net',
          to: 'support@example.com',
          subject: 'Question',
          text: 'Where is my order?',
          occurredAt: '2023-11-14T22:13:20.000Z',
        },
      },
      {
        id: 'evt-2',
        event: 'email.bounced',
        messageId: 'eml-9',
        mailbox: 'support@example.com',
        error: { detail: 'raw bounce detail must not escape' },
      },
      // Duplicate of evt-1: deduped inside the fan-out.
      {
        id: 'evt-1',
        event: 'email.received',
        message: {
          id: 'msg-1',
          from: 'customer@example.net',
          to: 'support@example.com',
          text: 'Where is my order?',
        },
      },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  const headers = new Headers({
    'x-platform-email-signature': signedHeader(emailBundle.webhookSecret, rawBody),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody,
      settings: emailSettings,
      secretReference: emailSecret,
    }),
    true,
  );
  const stale = new Headers({
    'x-platform-email-signature': signedHeader(
      emailBundle.webhookSecret,
      rawBody,
      nowSeconds - 3_600,
    ),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers: stale,
      rawBody,
      settings: emailSettings,
      secretReference: emailSecret,
    }),
    false,
  );
  assert.equal(await connector.verifyWebhook({ headers, rawBody }), false);

  const envelopes = await connector.normalizeWebhooks?.({ headers, body });
  assert.equal(envelopes?.length, 2);
  assert.equal(envelopes[0]?.payload['channel'], 'EMAIL');
  assert.equal(envelopes[0]?.payload['body'], 'Subject: Question\n\nWhere is my order?');
  assert.equal(envelopes[1]?.payload['kind'], 'messaging.delivery_receipt');
  assert.equal(envelopes[1]?.payload['status'], 'FAILED');
  assert.ok(!JSON.stringify(envelopes).includes('raw bounce detail'));
  assert.deepEqual(
    connector.identifyWebhooks?.({ headers, body }).map((entry) => entry.deliveryId),
    envelopes.map((envelope) => envelope.deliveryId),
  );
});

void test('email validate/health/discover read the provider account', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({ id: 'acct-1', domain: 'example.com' }),
  );
  const connector = emailWith(transport);
  await connector.validateConnection({ settings: emailSettings, secretReference: emailSecret });
  assert.equal(requests[0]?.url, 'https://api.email-provider.example/v1/account');
  const assets = await connector.discoverAssets?.({
    connectionId,
    settings: emailSettings,
    secretReference: emailSecret,
  });
  assert.equal(assets?.[0]?.providerId, 'support@example.com');
  assert.equal(assets[0]?.attributes['domain'], 'example.com');
});

// --- Web Chat ------------------------------------------------------------

const webChatSettings = {
  siteId: 'example-store',
  allowedOrigins: ['https://shop.example.com'],
  maxMessagesPerMinute: 2,
};
const webChatSecret = 'secret://env/web-chat/tenant-a';

function webChat() {
  return createWebChatConnector({
    secretResolver: createEnvSecretResolver(environment),
    now,
  });
}

async function sessionToken(conversationId = 'conv-1'): Promise<string> {
  const issued = await issueWebChatSessionToken({
    secretResolver: createEnvSecretResolver(environment),
    settings: webChatSettings,
    secretReference: webChatSecret,
    visitorId: 'visitor-1',
    conversationId,
    now,
  });
  assert.equal(issued.conversationId, conversationId);
  assert.ok(!issued.token.includes(webChatBundle.sessionSigningSecret));
  return issued.token;
}

function webChatMessage(clientMessageId: string, body = 'مرحبا'): Record<string, unknown> {
  return { type: 'web_chat.message', conversationId: 'conv-1', clientMessageId, body };
}

void test('web chat session token verifies inbound messages through ingress contract', async () => {
  const connector = webChat();
  const token = await sessionToken();
  const body = webChatMessage('client-1');
  const rawBody = Buffer.from(JSON.stringify(body));
  const headers = new Headers({
    'x-web-chat-session': token,
    origin: 'https://shop.example.com',
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody,
      settings: webChatSettings,
      secretReference: webChatSecret,
    }),
    true,
  );
  const envelope = await connector.normalizeWebhook({ headers: new Headers(), body });
  assert.equal(envelope.deliveryId, 'web-chat:conv-1:client-1');
  assert.equal(envelope.payload['channel'], 'WEB_CHAT');
  assert.equal(envelope.payload['providerConversationId'], 'conv-1');
  assert.equal(envelope.payload['body'], 'مرحبا');

  // Wrong origin, tampered token and conversation mismatch all fail closed.
  const wrongOrigin = new Headers({ 'x-web-chat-session': token, origin: 'https://evil.example' });
  assert.equal(
    await connector.verifyWebhook({
      headers: wrongOrigin,
      rawBody,
      settings: webChatSettings,
      secretReference: webChatSecret,
    }),
    false,
  );
  const tampered = new Headers({
    'x-web-chat-session': `${token.slice(0, -2)}aa`,
    origin: 'https://shop.example.com',
  });
  assert.equal(
    await connector.verifyWebhook({
      headers: tampered,
      rawBody,
      settings: webChatSettings,
      secretReference: webChatSecret,
    }),
    false,
  );
  const otherBody = Buffer.from(
    JSON.stringify({ ...webChatMessage('client-2'), conversationId: 'conv-other' }),
  );
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody: otherBody,
      settings: webChatSettings,
      secretReference: webChatSecret,
    }),
    false,
  );
});

void test('web chat expired token and per-conversation rate limit fail closed', async () => {
  const connector = webChat();
  const expired = await issueWebChatSessionToken({
    secretResolver: createEnvSecretResolver(environment),
    settings: { ...webChatSettings, sessionTtlSeconds: 300 },
    secretReference: webChatSecret,
    conversationId: 'conv-1',
    now: () => new Date((nowSeconds - 3_600) * 1_000),
  });
  const rawBody = Buffer.from(JSON.stringify(webChatMessage('client-x')));
  const expiredHeaders = new Headers({
    'x-web-chat-session': expired.token,
    origin: 'https://shop.example.com',
  });
  assert.equal(
    await connector.verifyWebhook({
      headers: expiredHeaders,
      rawBody,
      settings: webChatSettings,
      secretReference: webChatSecret,
    }),
    false,
  );

  const token = await sessionToken();
  const headers = new Headers({ 'x-web-chat-session': token, origin: 'https://shop.example.com' });
  // maxMessagesPerMinute = 2 in the fixture settings.
  for (const [index, expected] of [true, true, false].entries()) {
    const attempt = Buffer.from(JSON.stringify(webChatMessage(`client-rate-${String(index)}`)));
    assert.equal(
      await connector.verifyWebhook({
        headers,
        rawBody: attempt,
        settings: webChatSettings,
        secretReference: webChatSecret,
      }),
      expected,
    );
  }
});

void test('web chat outbound is a deterministic polling delivery record', async () => {
  const connector = webChat();
  const request = {
    connectionId,
    providerConversationId: 'conv-1',
    idempotencyKey: 'outbound-1',
    body: 'Reply from support',
    attachments: [],
    settings: webChatSettings,
    secretReference: webChatSecret,
  };
  const first = await connector.sendMessage(request);
  const retry = await connector.sendMessage(request);
  assert.equal(first.providerMessageId, retry.providerMessageId);
  const action = await connector.executeAction?.({
    connectionId,
    actionType: 'web_chat.message.send',
    idempotencyKey: 'action-1',
    input: { conversationId: 'conv-1', body: 'Reply' },
    settings: webChatSettings,
    secretReference: webChatSecret,
  });
  assert.equal(action?.result['delivery'], 'polling');
  assert.equal(action.result['realtime'], false);
  await assert.rejects(
    connector.sendMessage({ ...request, secretReference: 'secret://env/web-chat/missing' }),
  );
});

// --- Generic API ---------------------------------------------------------

const apiSettings = { callbackUrl: 'https://tenant-system.example/hooks/platform' };
const apiSecret = 'secret://env/api/tenant-a';

function genericApi(transport: typeof fetch) {
  return createGenericApiConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
    now,
  });
}

void test('generic api outbound posts signed callback through the ledger contract', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse({ id: 'api-msg-1' }));
  const result = await genericApi(transport).sendMessage({
    connectionId,
    providerConversationId: 'conv-9',
    idempotencyKey: 'outbound-1',
    body: 'Hello tenant system',
    attachments: [],
    settings: apiSettings,
    secretReference: apiSecret,
  });
  assert.equal(result.providerMessageId, 'api-msg-1');
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, apiSettings.callbackUrl);
  assert.equal(request.headers.get('authorization'), `Bearer ${apiBundle.apiKey}`);
  assert.match(request.headers.get('x-platform-api-signature') ?? '', /^t=\d+,v1=[0-9a-f]{64}$/u);
  assert.equal(request.body?.['type'], 'api.message.send');
});

void test('generic api rejects private callback URLs and maps errors bounded', async () => {
  const { fetch: transport } = stubTransport(() =>
    jsonResponse({ detail: 'raw callback detail' }, 500),
  );
  const connector = genericApi(transport);
  await assert.rejects(
    connector.validateConnection({
      settings: { callbackUrl: 'https://169.254.169.254/latest/meta-data' },
      secretReference: apiSecret,
    }),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    connector.sendMessage({
      connectionId,
      providerConversationId: 'conv-9',
      idempotencyKey: 'outbound-err',
      body: 'Boom',
      attachments: [],
      settings: apiSettings,
      secretReference: apiSecret,
    }),
    (error: unknown) =>
      error instanceof ConnectorError &&
      error.code === 'PROVIDER_UNAVAILABLE' &&
      !error.message.includes('raw callback detail'),
  );
});

void test('generic api inbound webhook verifies and fans out', async () => {
  const connector = genericApi(stubTransport(() => jsonResponse({})).fetch);
  const body = {
    events: [
      { type: 'api.message', conversationId: 'conv-9', messageId: 'm-1', body: 'Hi there' },
      { type: 'api.delivery_receipt', messageId: 'api-msg-1', status: 'DELIVERED' },
    ],
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  const headers = new Headers({
    'x-platform-api-signature': signedHeader(apiBundle.webhookSecret, rawBody),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody,
      settings: apiSettings,
      secretReference: apiSecret,
    }),
    true,
  );
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers(),
      rawBody,
      settings: apiSettings,
      secretReference: apiSecret,
    }),
    false,
  );
  const envelopes = await connector.normalizeWebhooks?.({ headers, body });
  assert.equal(envelopes?.length, 2);
  assert.equal(envelopes[0]?.payload['channel'], 'API');
  assert.equal(envelopes[1]?.payload['status'], 'DELIVERED');
});

void test('all three adapters register under their boundary keys', () => {
  const registry = new ConnectorRegistry();
  registry.register(emailWith(stubTransport(() => jsonResponse({})).fetch));
  registry.register(webChat());
  registry.register(genericApi(stubTransport(() => jsonResponse({})).fetch));
  assert.deepEqual(registry.keys(), ['api', 'email', 'web-chat']);
});
