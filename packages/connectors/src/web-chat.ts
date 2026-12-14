import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ConnectorManifest } from '@platform/contracts';
import { z } from 'zod';
import type {
  MessagingConnector,
  OutboundMessageRequest,
  ProviderActionRequest,
  ProviderActionResult,
  ProviderAsset,
  WebhookEnvelope,
} from './index.js';
import { ConnectorError, webhookEnvelopeSchema } from './index.js';
import { parseSecretReference, type SecretResolver } from './secret-resolver.js';

/**
 * Real Web Chat adapter (workstream 7, third increment), separate from the
 * `development-web-chat` fixture. Registers only when
 * `ENABLE_WEB_CHAT_CONNECTOR=true`; otherwise production has no Web Chat
 * route (fail closed, never a fixture fallback). This is the tenant's own
 * website chat channel — there is no external provider.
 *
 * Visitor sessions: the tenant site/widget obtains a short-lived signed
 * session token server-side via {@link issueWebChatSessionToken}
 * (`v1.<base64url payload>.<base64url HMAC-SHA256>`, payload
 * `{siteId, visitorId, conversationId, iat, exp, nonce}`) under the
 * per-connection `sessionSigningSecret` from the `secret://` bundle
 * `{sessionSigningSecret}`. The signing secret never reaches the browser.
 *
 * Inbound contract (existing webhook ingress, no parallel endpoint):
 * `POST /v1/webhooks/web-chat/<connectionId>` with headers
 * `x-web-chat-session: <token>` and `Origin: <allowlisted origin>`, body
 * `{type: "web_chat.message", conversationId, clientMessageId, body,
 * sentAt?}`. Verification checks token signature/expiry/site binding and
 * that the body's conversation matches the token (the session header is
 * not persisted in the delivery ledger, so normalization binds from the
 * verified body), exact Origin
 * allowlist match, message bounds and a per-conversation fixed-window
 * rate limit; every failure answers the uniform ingress 401. Ingress
 * persists one deduped delivery row per `clientMessageId` and the worker
 * normalizes it into the canonical inbox (channel `WEB_CHAT`). The API's
 * webhook rate-limit bucket additionally bounds ingress per connection/IP.
 *
 * Outbound: sends go through the committed outbound/provider-action
 * ledger like every channel; the adapter records a deterministic delivery
 * id and the widget retrieves replies by polling the canonical
 * conversation. Honest limit: there is NO realtime transport
 * (websocket/SSE) in this increment, and no widget/polling endpoint is
 * claimed here — only the connector contract behind them.
 *
 * Per-connection settings: `siteId` (required slug), `allowedOrigins`
 * (required, 1–10 exact HTTPS origins; loopback HTTP allowed for local
 * development), `sessionTtlSeconds` (300–86400, default 3600),
 * `maxMessagesPerMinute` (1–120, default 20, per conversation, in-memory
 * per API instance), `maxMessageLength` (1–20000, default 4000).
 */

export const WEB_CHAT_CONNECTOR_KEY = 'web-chat';

export const WEB_CHAT_SUPPORTED_ACTION_TYPES = ['web_chat.message.send'] as const;

export const webChatManifest: ConnectorManifest = {
  key: WEB_CHAT_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'MESSAGING',
  capabilities: ['messaging.inbound', 'messaging.outbound', 'webhooks', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {sessionSigningSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['siteId', 'allowedOrigins'],
    properties: {
      siteId: { type: 'string' },
      allowedOrigins: { type: 'array', items: { type: 'string' } },
      sessionTtlSeconds: { type: 'integer', minimum: 300, maximum: 86400 },
      maxMessagesPerMinute: { type: 'integer', minimum: 1, maximum: 120 },
      maxMessageLength: { type: 'integer', minimum: 1, maximum: 20000 },
    },
    additionalProperties: false,
  },
};

export interface WebChatConnectorOptions {
  secretResolver: SecretResolver;
  now?: () => Date;
}

const originSchema = z
  .string()
  .max(500)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        const loopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
        return (
          url.origin === value &&
          url.username === '' &&
          url.password === '' &&
          (url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
        );
      } catch {
        return false;
      }
    },
    { message: 'Origin must be a bare HTTPS origin' },
  );

const settingsSchema = z
  .object({
    siteId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9][a-z0-9-]*$/u),
    allowedOrigins: z.array(originSchema).min(1).max(10),
    sessionTtlSeconds: z.number().int().min(300).max(86_400).default(3_600),
    maxMessagesPerMinute: z.number().int().min(1).max(120).default(20),
    maxMessageLength: z.number().int().min(1).max(20_000).default(4_000),
  })
  .strict();

type WebChatSettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({ sessionSigningSecret: z.string().min(16).max(4_096) })
  .strict();

type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const sessionPayloadSchema = z.object({
  siteId: z.string().min(1).max(100),
  visitorId: z.string().min(1).max(200),
  conversationId: z.string().min(1).max(200),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
  nonce: z.string().min(1).max(100),
});

type SessionPayload = z.infer<typeof sessionPayloadSchema>;

const inboundBodySchema = z
  .object({
    type: z.literal('web_chat.message'),
    conversationId: z.string().min(1).max(200),
    clientMessageId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._-]+$/u),
    body: z.string().min(1).max(20_000),
    sentAt: z.iso.datetime().optional(),
  })
  .strict();

const sendInputSchema = z
  .object({
    conversationId: z.string().min(1).max(500),
    body: z.string().min(1).max(20_000),
  })
  .strict();

const sessionHeader = 'x-web-chat-session';
const maximumActionInputBytes = 65_536;
const maximumUrlsPerMessage = 5;

function fixedTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function parseSettings(settings: Record<string, unknown>): WebChatSettings {
  const parsed = settingsSchema.safeParse(settings);
  if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
  return parsed.data;
}

async function resolveBundle(
  secretResolver: SecretResolver,
  secretReference: string | undefined,
): Promise<CredentialBundle> {
  if (!secretReference) throw new ConnectorError('AUTHENTICATION_FAILED', false);
  parseSecretReference(secretReference);
  const resolved = await secretResolver.resolve(secretReference);
  let decoded: unknown;
  try {
    decoded = JSON.parse(resolved.reveal());
  } catch {
    throw new ConnectorError('AUTHENTICATION_FAILED', false);
  }
  const bundle = credentialBundleSchema.safeParse(decoded);
  if (!bundle.success) throw new ConnectorError('AUTHENTICATION_FAILED', false);
  return bundle.data;
}

function signSession(payload: SessionPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(`v1.${encoded}`).digest('base64url');
  return `v1.${encoded}.${signature}`;
}

function decodeSession(
  token: string,
): { payload: SessionPayload; signed: string; signature: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const payload = sessionPayloadSchema.safeParse(decoded);
  if (!payload.success) return null;
  return { payload: payload.data, signed: `v1.${parts[1]}`, signature: parts[2] };
}

/**
 * Issue a visitor session token server-side. The signing secret is resolved
 * from the connection's `secret://` reference and never returned; only the
 * expiring token, its ids and expiry leave this function.
 */
export async function issueWebChatSessionToken(input: {
  secretResolver: SecretResolver;
  settings: Record<string, unknown>;
  secretReference: string;
  visitorId?: string;
  conversationId?: string;
  now?: () => Date;
}): Promise<{ token: string; visitorId: string; conversationId: string; expiresAt: string }> {
  const settings = parseSettings(input.settings);
  const bundle = await resolveBundle(input.secretResolver, input.secretReference);
  const issuedAt = Math.floor((input.now ?? (() => new Date()))().getTime() / 1_000);
  const payload: SessionPayload = {
    siteId: settings.siteId,
    visitorId: input.visitorId ?? randomUUID(),
    conversationId: input.conversationId ?? randomUUID(),
    iat: issuedAt,
    exp: issuedAt + settings.sessionTtlSeconds,
    nonce: randomUUID(),
  };
  if (!sessionPayloadSchema.safeParse(payload).success) {
    throw new ConnectorError('INVALID_REQUEST', false);
  }
  return {
    token: signSession(payload, bundle.sessionSigningSecret),
    visitorId: payload.visitorId,
    conversationId: payload.conversationId,
    expiresAt: new Date(payload.exp * 1_000).toISOString(),
  };
}

export function createWebChatConnector(options: WebChatConnectorOptions): MessagingConnector {
  const now = options.now ?? (() => new Date());
  // Per-conversation fixed window, in-memory per API instance (documented
  // limit; the API webhook bucket is the outer bound).
  const windows = new Map<string, { windowStartMs: number; count: number }>();

  function withinRateLimit(key: string, limit: number): boolean {
    const nowMs = now().getTime();
    const window = windows.get(key);
    if (!window || nowMs - window.windowStartMs >= 60_000) {
      if (windows.size > 10_000) windows.clear();
      windows.set(key, { windowStartMs: nowMs, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= limit;
  }

  function normalize(body: unknown): WebhookEnvelope {
    const parsed = inboundBodySchema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    // Ingress verified the session token and its conversation binding
    // before persisting this delivery; the worker re-normalizes that
    // verified ledger payload (the session header is not persisted).
    return webhookEnvelopeSchema.parse({
      deliveryId: `web-chat:${parsed.data.conversationId}:${parsed.data.clientMessageId}`,
      eventType: 'web_chat.message.received',
      occurredAt: parsed.data.sentAt,
      resource: { type: 'web_chat_conversation', providerId: parsed.data.conversationId },
      payload: {
        kind: 'messaging.inbound_message',
        channel: 'WEB_CHAT',
        providerConversationId: parsed.data.conversationId,
        providerMessageId: parsed.data.clientMessageId,
        body: parsed.data.body,
        ...(parsed.data.sentAt ? { sentAt: parsed.data.sentAt } : {}),
      },
    });
  }

  async function recordDelivery(input: {
    connectionId: string;
    settings: Record<string, unknown>;
    secretReference: string | undefined;
    idempotencyKey: string;
    conversationId: string;
    body: string;
  }): Promise<{ providerMessageId: string }> {
    parseSettings(input.settings);
    // Fail closed when the connection secret cannot resolve, even though
    // polling delivery itself needs no external call.
    await resolveBundle(options.secretResolver, input.secretReference);
    const parsed = sendInputSchema.safeParse({
      conversationId: input.conversationId,
      body: input.body,
    });
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    return {
      providerMessageId: `webchat:${createHash('sha256')
        .update(`${input.connectionId}:${input.idempotencyKey}`)
        .digest('hex')
        .slice(0, 32)}`,
    };
  }

  return {
    manifest: webChatManifest,
    messagingChannels: ['WEB_CHAT'],

    async verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const token = headers.get(sessionHeader);
      const origin = headers.get('origin');
      if (!token || !origin || !secretReference) return false;
      let parsedSettings: WebChatSettings;
      let bundle: CredentialBundle;
      try {
        parsedSettings = parseSettings(settings ?? {});
        bundle = await resolveBundle(options.secretResolver, secretReference);
      } catch {
        return false;
      }
      if (!parsedSettings.allowedOrigins.includes(origin)) return false;
      const session = decodeSession(token);
      if (!session || session.payload.siteId !== parsedSettings.siteId) return false;
      const expected = createHmac('sha256', bundle.sessionSigningSecret)
        .update(session.signed)
        .digest('base64url');
      if (!fixedTimeEquals(session.signature, expected)) return false;
      const nowSeconds = Math.floor(now().getTime() / 1_000);
      if (session.payload.exp <= nowSeconds || session.payload.iat > nowSeconds + 60) return false;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.from(rawBody).toString('utf8')) as unknown;
      } catch {
        return false;
      }
      const message = inboundBodySchema.safeParse(body);
      if (!message.success) return false;
      if (message.data.conversationId !== session.payload.conversationId) return false;
      if (message.data.body.length > parsedSettings.maxMessageLength) return false;
      // Abuse controls: no control-character floods, bounded link count.
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(message.data.body)) return false;
      if ((message.data.body.match(/https?:\/\//giu) ?? []).length > maximumUrlsPerMessage) {
        return false;
      }
      return withinRateLimit(
        `${parsedSettings.siteId}:${session.payload.conversationId}`,
        parsedSettings.maxMessagesPerMinute,
      );
    },

    identifyWebhook({ body }): { deliveryId: string; eventType: string } {
      const envelope = normalize(body);
      return { deliveryId: envelope.deliveryId, eventType: envelope.eventType };
    },

    normalizeWebhook({ body }): Promise<WebhookEnvelope> {
      return Promise.resolve(normalize(body));
    },

    async validateConnection({ settings, secretReference }): Promise<void> {
      parseSettings(settings);
      await resolveBundle(options.secretResolver, secretReference);
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      const started = Date.now();
      parseSettings(settings);
      await resolveBundle(options.secretResolver, secretReference);
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const parsed = parseSettings(settings);
      await resolveBundle(options.secretResolver, secretReference);
      return [
        {
          assetType: 'web_chat_site',
          providerId: parsed.siteId,
          state: 'ACTIVE',
          attributes: { allowedOrigins: parsed.allowedOrigins },
        },
      ];
    },

    supportedActionTypes: WEB_CHAT_SUPPORTED_ACTION_TYPES,

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      if (input.actionType !== 'web_chat.message.send') {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const parsed = sendInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await recordDelivery({
        connectionId: input.connectionId,
        settings: input.settings,
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        conversationId: parsed.data.conversationId,
        body: parsed.data.body,
      });
      return {
        providerActionId: providerMessageId,
        // Honest delivery semantics: polling record, no realtime transport.
        result: {
          providerMessageId,
          actionType: input.actionType,
          delivery: 'polling',
          realtime: false,
        },
        completedAt: now().toISOString(),
      };
    },

    async sendMessage(input: OutboundMessageRequest) {
      if (input.attachments.length > 0) {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const { providerMessageId } = await recordDelivery({
        connectionId: input.connectionId,
        settings: input.settings ?? {},
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        conversationId: input.providerConversationId,
        body: input.body,
      });
      return { providerMessageId, acceptedAt: now().toISOString() };
    },
  };
}
