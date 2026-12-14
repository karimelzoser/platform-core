import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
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
 * Real generic API channel adapter (workstream 7, third increment),
 * separate from the `development-api` fixture. Registers only when
 * `ENABLE_GENERIC_API_CONNECTOR=true`; otherwise production has no generic
 * API route (fail closed, never a fixture fallback).
 *
 * For tenant systems with no named provider: inbound messages arrive on
 * the existing webhook ingress signed with the per-connection webhook
 * secret; outbound messages are POSTed to the connection's HTTPS
 * `callbackUrl` through the committed outbound/provider-action ledger.
 *
 * - Bundle `{apiKey, webhookSecret}` behind a `secret://` reference only.
 * - Inbound: header `x-platform-api-signature: t=<unix>,v1=<hex>` (HMAC
 *   of `<t>.<rawBody>`, tolerance default 300s), body
 *   `{type: "api.message", conversationId, messageId, body, sentAt?}` or
 *   a delivery receipt `{type: "api.delivery_receipt", messageId, status,
 *   occurredAt?}`; bounded `{events: [...]}` batches fan out.
 * - Outbound: `POST callbackUrl` with `Authorization: Bearer <apiKey>`,
 *   `Idempotency-Key: <sha256 hash>` and `x-platform-api-signature` over
 *   the JSON body under the webhook secret, payload
 *   `{type: "api.message.send", conversationId, body, idempotencyKey}`.
 *   A 2xx `{id}`/`{message_id}` is the provider message id; a bare 2xx
 *   derives a deterministic id from the idempotency key.
 * - `callbackUrl` is a tenant setting, so it is constrained: HTTPS only,
 *   no credentials, no loopback/private/link-local literal hosts.
 *   Residual risk, documented honestly: DNS rebinding to a private
 *   address is not resolved here and needs egress policy at deploy time.
 * - Bounded error mapping; raw callback detail never escapes. Staging
 *   certification against a real tenant system is still owed.
 */

export const GENERIC_API_CONNECTOR_KEY = 'api';

export const GENERIC_API_SUPPORTED_ACTION_TYPES = ['api.message.send'] as const;

export const genericApiManifest: ConnectorManifest = {
  key: GENERIC_API_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'GENERIC',
  capabilities: ['messaging.inbound', 'messaging.outbound', 'webhooks', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['callbackUrl'],
    properties: {
      callbackUrl: { type: 'string', format: 'uri' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
    },
    additionalProperties: false,
  },
};

export interface GenericApiConnectorOptions {
  secretResolver: SecretResolver;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => Date;
}

function isPrivateLiteralHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8')) {
    return host.includes(':');
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

const settingsSchema = z
  .object({
    callbackUrl: z
      .url()
      .max(2_000)
      .refine(
        (value) => {
          const url = new URL(value);
          return (
            url.protocol === 'https:' &&
            url.username === '' &&
            url.password === '' &&
            !isPrivateLiteralHost(url.hostname)
          );
        },
        { message: 'Callback URL must be public HTTPS without credentials' },
      ),
    webhookTimestampToleranceSeconds: z.number().int().min(60).max(3_600).optional(),
  })
  .strict();

type GenericApiSettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({
    apiKey: z.string().min(1).max(4_096),
    webhookSecret: z.string().min(1).max(4_096),
  })
  .strict();

type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const inboundEventSchema = z
  .object({
    type: z.literal('api.message'),
    conversationId: z.string().min(1).max(500),
    messageId: z.string().min(1).max(500),
    body: z.string().min(1).max(20_000),
    sentAt: z.iso.datetime().optional(),
  })
  .strict();

const receiptEventSchema = z
  .object({
    type: z.literal('api.delivery_receipt'),
    messageId: z.string().min(1).max(500),
    status: z.enum(['SENT', 'DELIVERED', 'READ', 'FAILED']),
    occurredAt: z.iso.datetime().optional(),
  })
  .strict();

const webhookEventSchema = z.union([inboundEventSchema, receiptEventSchema]);
const webhookBodySchema = z.union([
  webhookEventSchema,
  z.object({ events: z.array(webhookEventSchema).min(1).max(200) }).strict(),
]);

const sendInputSchema = z
  .object({
    conversationId: z.string().min(1).max(500),
    body: z.string().min(1).max(20_000),
  })
  .strict();

const signatureHeader = 'x-platform-api-signature';
const maximumProviderResponseBytes = 1_048_576;
const maximumActionInputBytes = 65_536;
/** Hard fan-out bound per delivery; beyond it the payload is rejected. */
export const MAXIMUM_GENERIC_API_WEBHOOK_FANOUT = 200;

function fixedTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
}

export function createGenericApiConnector(options: GenericApiConnectorOptions): MessagingConnector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());

  function parseSettings(settings: Record<string, unknown>): GenericApiSettings {
    const parsed = settingsSchema.safeParse(settings);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    return parsed.data;
  }

  async function resolveBundle(secretReference: string | undefined): Promise<CredentialBundle> {
    if (!secretReference) throw new ConnectorError('AUTHENTICATION_FAILED', false);
    parseSecretReference(secretReference);
    const resolved = await options.secretResolver.resolve(secretReference);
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

  async function sendToCallback(input: {
    settings: Record<string, unknown>;
    secretReference: string | undefined;
    idempotencyKey: string;
    conversationId: string;
    body: string;
  }): Promise<{ providerMessageId: string }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const parsed = sendInputSchema.safeParse({
      conversationId: input.conversationId,
      body: input.body,
    });
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const correlation = createHash('sha256').update(input.idempotencyKey).digest('hex');
    const payload = JSON.stringify({
      type: 'api.message.send',
      conversationId: parsed.data.conversationId,
      body: parsed.data.body,
      idempotencyKey: correlation,
    });
    const timestamp = Math.floor(now().getTime() / 1_000);
    const signature = createHmac('sha256', bundle.webhookSecret)
      .update(`${String(timestamp)}.`)
      .update(payload)
      .digest('hex');
    let response: Response;
    try {
      response = await transport(settings.callbackUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bundle.apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': correlation,
          [signatureHeader]: `t=${String(timestamp)},v1=${signature}`,
        },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    const text = await response.text().catch(() => '');
    if (text.length > maximumProviderResponseBytes) {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    if (!response.ok) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));
      if (response.status === 429) {
        throw new ConnectorError('RATE_LIMITED', true, retryAfterSeconds);
      }
      if (response.status === 401 || response.status === 403) {
        throw new ConnectorError('AUTHENTICATION_FAILED', false);
      }
      if (response.status >= 500) {
        throw new ConnectorError('PROVIDER_UNAVAILABLE', true, retryAfterSeconds);
      }
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    let decoded: unknown;
    try {
      decoded = text === '' ? undefined : (JSON.parse(text) as unknown);
    } catch {
      decoded = undefined;
    }
    const ack = z
      .object({
        id: z.string().min(1).max(500).optional(),
        message_id: z.string().min(1).max(500).optional(),
      })
      .safeParse(decoded);
    const providerMessageId = ack.success ? (ack.data.id ?? ack.data.message_id) : undefined;
    return { providerMessageId: providerMessageId ?? `api:${correlation.slice(0, 32)}` };
  }

  function normalizeWebhooks(body: unknown): WebhookEnvelope[] {
    const parsed = webhookBodySchema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const events = 'events' in parsed.data ? parsed.data.events : [parsed.data];
    const envelopes: WebhookEnvelope[] = [];
    const seen = new Set<string>();
    for (const event of events) {
      const envelope =
        event.type === 'api.message'
          ? webhookEnvelopeSchema.parse({
              deliveryId: `api:message:${event.conversationId}:${event.messageId}`,
              eventType: 'api.message.received',
              occurredAt: event.sentAt,
              resource: { type: 'api_conversation', providerId: event.conversationId },
              payload: {
                kind: 'messaging.inbound_message',
                channel: 'API',
                providerConversationId: event.conversationId,
                providerMessageId: event.messageId,
                body: event.body,
                ...(event.sentAt ? { sentAt: event.sentAt } : {}),
              },
            })
          : webhookEnvelopeSchema.parse({
              deliveryId: `api:receipt:${event.messageId}:${event.status}`,
              eventType: 'api.message.status',
              occurredAt: event.occurredAt,
              resource: { type: 'api_message', providerId: event.messageId },
              payload: {
                kind: 'messaging.delivery_receipt',
                providerMessageId: event.messageId,
                status: event.status,
                ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
              },
            });
      if (seen.has(envelope.deliveryId)) continue;
      seen.add(envelope.deliveryId);
      envelopes.push(envelope);
      if (envelopes.length > MAXIMUM_GENERIC_API_WEBHOOK_FANOUT) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
    }
    return envelopes;
  }

  function firstEnvelope(body: unknown): WebhookEnvelope {
    const envelope = normalizeWebhooks(body)[0];
    if (!envelope) throw new ConnectorError('INVALID_REQUEST', false);
    return envelope;
  }

  return {
    manifest: genericApiManifest,
    messagingChannels: ['API'],

    async verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const provided = headers.get(signatureHeader);
      if (!provided || !secretReference) return false;
      const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/u.exec(provided.trim());
      if (!match) return false;
      let bundle: CredentialBundle;
      try {
        bundle = await resolveBundle(secretReference);
      } catch {
        return false;
      }
      const tolerance =
        settingsSchema.partial().safeParse(settings ?? {}).data?.webhookTimestampToleranceSeconds ??
        300;
      if (Math.abs(Math.floor(now().getTime() / 1_000) - Number(match[1])) > tolerance) {
        return false;
      }
      const expected = createHmac('sha256', bundle.webhookSecret)
        .update(`${match[1] ?? ''}.`)
        .update(rawBody)
        .digest('hex');
      return fixedTimeEquals(match[2] ?? '', expected);
    },

    identifyWebhook({ body }): { deliveryId: string; eventType: string } {
      const envelope = firstEnvelope(body);
      return { deliveryId: envelope.deliveryId, eventType: envelope.eventType };
    },

    identifyWebhooks({ body }): readonly { deliveryId: string; eventType: string }[] {
      return normalizeWebhooks(body).map((envelope) => ({
        deliveryId: envelope.deliveryId,
        eventType: envelope.eventType,
      }));
    },

    normalizeWebhook({ body }): Promise<WebhookEnvelope> {
      return Promise.resolve(firstEnvelope(body));
    },

    normalizeWebhooks({ body }): Promise<readonly WebhookEnvelope[]> {
      return Promise.resolve(normalizeWebhooks(body));
    },

    async validateConnection({ settings, secretReference }): Promise<void> {
      // No probe call: an arbitrary tenant callback must not receive
      // unsolicited traffic at connect time. Settings + secret only.
      parseSettings(settings);
      await resolveBundle(secretReference);
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      const started = Date.now();
      parseSettings(settings);
      await resolveBundle(secretReference);
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const parsed = parseSettings(settings);
      await resolveBundle(secretReference);
      return [
        {
          assetType: 'api_callback',
          providerId: new URL(parsed.callbackUrl).origin,
          state: 'ACTIVE',
          attributes: {},
        },
      ];
    },

    supportedActionTypes: GENERIC_API_SUPPORTED_ACTION_TYPES,

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      if (input.actionType !== 'api.message.send') {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const parsed = sendInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await sendToCallback({
        settings: input.settings,
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        conversationId: parsed.data.conversationId,
        body: parsed.data.body,
      });
      return {
        providerActionId: providerMessageId,
        result: { providerMessageId, actionType: input.actionType },
        completedAt: now().toISOString(),
      };
    },

    async sendMessage(input: OutboundMessageRequest) {
      if (input.attachments.length > 0) {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const { providerMessageId } = await sendToCallback({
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
