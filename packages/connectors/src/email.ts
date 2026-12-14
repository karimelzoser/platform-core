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
 * Real Email adapter (workstream 7, third increment), separate from the
 * `development-email` fixture. Registers only when
 * `ENABLE_EMAIL_CONNECTOR=true`; otherwise production has no Email route
 * (fail closed, never a fixture fallback).
 *
 * Transport is a generic HTTPS email-provider API shape — no SMTP/IMAP
 * library is bundled and no vendor is hard-coded:
 *
 * ```text
 * POST {providerBaseUrl}/v1/messages
 *   Authorization: Bearer <apiKey>
 *   Idempotency-Key: <sha256 of the platform idempotency key>
 *   { from: {email, name?}, to: [{email}], subject, text?, html?,
 *     reply_to?, headers: {"X-Platform-Idempotency-Key": "<hash>"} }
 *   -> 2xx { id } (or { message_id })
 * GET  {providerBaseUrl}/v1/account -> 2xx { id?, domain? }   (validate/health)
 * ```
 *
 * `providerBaseUrl` is operator-controlled (`EMAIL_PROVIDER_API_BASE_URL`),
 * never taken from tenant settings, and must be HTTPS (loopback HTTP only
 * for local contract testing). A concrete vendor whose API differs needs a
 * thin mapping at this boundary; staging certification against the chosen
 * vendor is still owed and enabling the flag is not a production claim.
 *
 * Per-connection settings: `fromAddress` (required), `fromName`, `replyTo`,
 * `defaultSubject`, optional `webhookTimestampToleranceSeconds`. The
 * resolved secret is a JSON bundle `{apiKey, webhookSecret}` behind a
 * `secret://` reference only, resolved at provider-call time.
 *
 * Inbound mail arrives by provider webhook (IMAP polling is not
 * implemented): header `x-platform-email-signature: t=<unix>,v1=<hex>`
 * where `v1` is HMAC-SHA256 of `<t>.<rawBody>` under the per-connection
 * webhook secret, bounded by a timestamp tolerance (default 300s). One
 * delivery may carry one event or a bounded `{events: [...]}` batch
 * (multi-event fan-out parity); `email.received` normalizes to a canonical
 * inbound message and sent/delivered/read/failed/bounced/complained to a
 * delivery receipt. Bounded error mapping; raw provider detail never
 * escapes. HTML bodies are passed through as authored by the tenant's
 * approved sender path — this adapter does not sanitize them.
 */

export const EMAIL_CONNECTOR_KEY = 'email';

export const EMAIL_SUPPORTED_ACTION_TYPES = ['email.message.send'] as const;

export const emailManifest: ConnectorManifest = {
  key: EMAIL_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'EMAIL',
  capabilities: ['messaging.inbound', 'messaging.outbound', 'webhooks', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['fromAddress'],
    properties: {
      fromAddress: { type: 'string', format: 'email' },
      fromName: { type: 'string' },
      replyTo: { type: 'string', format: 'email' },
      defaultSubject: { type: 'string' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
    },
    additionalProperties: false,
  },
};

export interface EmailConnectorOptions {
  secretResolver: SecretResolver;
  /** Operator-controlled provider API origin. Must be HTTPS (loopback HTTP for tests). */
  providerBaseUrl: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => Date;
}

const settingsSchema = z
  .object({
    fromAddress: z.email().max(500),
    fromName: z.string().min(1).max(200).optional(),
    replyTo: z.email().max(500).optional(),
    defaultSubject: z.string().min(1).max(200).optional(),
    webhookTimestampToleranceSeconds: z.number().int().min(60).max(3_600).optional(),
  })
  .strict();

type EmailSettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({
    apiKey: z.string().min(1).max(4_096),
    webhookSecret: z.string().min(1).max(4_096),
  })
  .strict();

type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const sendInputSchema = z
  .object({
    to: z.email().max(500),
    subject: z.string().min(1).max(998),
    text: z.string().min(1).max(100_000).optional(),
    html: z.string().min(1).max(200_000).optional(),
    replyTo: z.email().max(500).optional(),
  })
  .strict()
  .refine((value) => value.text !== undefined || value.html !== undefined, {
    message: 'At least one of text or html is required',
  });

const sendResponseSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  message_id: z.string().min(1).max(500).optional(),
});

const accountResponseSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  domain: z.string().min(1).max(500).optional(),
});

const receivedEventSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  event: z.literal('email.received'),
  message: z.object({
    id: z.string().min(1).max(500),
    from: z.email().max(500),
    to: z.email().max(500),
    subject: z.string().max(998).optional(),
    text: z.string().max(100_000).optional(),
    html: z.string().max(200_000).optional(),
    occurredAt: z.iso.datetime().optional(),
  }),
});

const receiptEventSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  event: z.enum([
    'email.sent',
    'email.delivered',
    'email.read',
    'email.failed',
    'email.bounced',
    'email.complained',
  ]),
  messageId: z.string().min(1).max(500),
  mailbox: z.email().max(500).optional(),
  occurredAt: z.iso.datetime().optional(),
  // Provider error detail is deliberately not copied into canonical state.
  error: z.unknown().optional(),
});

const webhookEventSchema = z.union([receivedEventSchema, receiptEventSchema]);
const webhookBodySchema = z.union([
  webhookEventSchema,
  z.object({ events: z.array(webhookEventSchema).min(1).max(200) }),
]);

const signatureHeader = 'x-platform-email-signature';
const maximumProviderResponseBytes = 1_048_576;
const maximumActionInputBytes = 262_144;
/** Hard fan-out bound per delivery; beyond it the payload is rejected. */
export const MAXIMUM_EMAIL_WEBHOOK_FANOUT = 200;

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

function mapProviderError(status: number, retryAfter: string | null): ConnectorError {
  const retryAfterSeconds = parseRetryAfter(retryAfter);
  if (status === 429) return new ConnectorError('RATE_LIMITED', true, retryAfterSeconds);
  if (status === 401 || status === 403) return new ConnectorError('AUTHENTICATION_FAILED', false);
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', true, retryAfterSeconds);
  if (status >= 400) return new ConnectorError('INVALID_REQUEST', false);
  return new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
}

/** Bounded plain-text fallback for HTML-only inbound mail. Not a sanitizer. */
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/p>/giu, '\n\n')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/[ \t]+/gu, ' ')
    .trim();
}

export function createEmailConnector(options: EmailConnectorOptions): MessagingConnector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());
  const baseUrl = options.providerBaseUrl.replace(/\/+$/u, '');
  const parsedBase = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(loopback && parsedBase.protocol === 'http:')) {
    throw new Error('Email provider API base URL must be HTTPS');
  }
  if (parsedBase.username !== '' || parsedBase.password !== '') {
    throw new Error('Email provider API base URL must not carry credentials');
  }

  function parseSettings(settings: Record<string, unknown>): EmailSettings {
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

  async function providerRequest(input: {
    bundle: CredentialBundle;
    method: 'GET' | 'POST';
    path: string;
    idempotencyKey?: string;
    body?: Record<string, unknown>;
  }): Promise<unknown> {
    let response: Response;
    try {
      response = await transport(`${baseUrl}${input.path}`, {
        method: input.method,
        headers: {
          authorization: `Bearer ${input.bundle.apiKey}`,
          ...(input.body ? { 'content-type': 'application/json' } : {}),
          ...(input.idempotencyKey ? { 'idempotency-key': input.idempotencyKey } : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    const text = await response.text().catch(() => '');
    if (text.length > maximumProviderResponseBytes) {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    if (!response.ok) throw mapProviderError(response.status, response.headers.get('retry-after'));
    try {
      return text === '' ? undefined : (JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  }

  async function sendEmail(input: {
    settings: Record<string, unknown>;
    secretReference: string | undefined;
    idempotencyKey: string;
    message: z.infer<typeof sendInputSchema>;
  }): Promise<{ providerMessageId: string }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const correlation = createHash('sha256').update(input.idempotencyKey).digest('hex');
    const decoded = await providerRequest({
      bundle,
      method: 'POST',
      path: '/v1/messages',
      idempotencyKey: correlation,
      body: {
        from: {
          email: settings.fromAddress,
          ...(settings.fromName ? { name: settings.fromName } : {}),
        },
        to: [{ email: input.message.to }],
        subject: input.message.subject,
        ...(input.message.text ? { text: input.message.text } : {}),
        ...(input.message.html ? { html: input.message.html } : {}),
        ...((input.message.replyTo ?? settings.replyTo)
          ? { reply_to: { email: input.message.replyTo ?? settings.replyTo } }
          : {}),
        headers: { 'X-Platform-Idempotency-Key': correlation },
      },
    });
    const parsed = sendResponseSchema.safeParse(decoded);
    const providerMessageId = parsed.success
      ? (parsed.data.id ?? parsed.data.message_id)
      : undefined;
    if (!providerMessageId) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
    return { providerMessageId };
  }

  async function fetchAccount(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<{ settings: EmailSettings; account: z.infer<typeof accountResponseSchema> }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const decoded = await providerRequest({ bundle, method: 'GET', path: '/v1/account' });
    const account = accountResponseSchema.safeParse(decoded);
    if (!account.success) throw new ConnectorError('AUTHENTICATION_FAILED', false);
    return { settings, account: account.data };
  }

  function normalizeWebhooks(body: unknown): WebhookEnvelope[] {
    const parsed = webhookBodySchema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const events = 'events' in parsed.data ? parsed.data.events : [parsed.data];
    const envelopes: WebhookEnvelope[] = [];
    const seen = new Set<string>();
    const push = (envelope: WebhookEnvelope): void => {
      if (seen.has(envelope.deliveryId)) return;
      seen.add(envelope.deliveryId);
      envelopes.push(envelope);
      if (envelopes.length > MAXIMUM_EMAIL_WEBHOOK_FANOUT) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
    };
    for (const event of events) {
      if (event.event === 'email.received') {
        const message = event.message;
        const text = message.text?.trim() ? message.text : htmlToText(message.html ?? '');
        if (!text.trim()) continue; // No actionable canonical body; raw stays in ledger.
        const subject = message.subject?.trim();
        const bodyText = (subject ? `Subject: ${subject}\n\n${text}` : text).slice(0, 20_000);
        push(
          webhookEnvelopeSchema.parse({
            deliveryId: `email:received:${event.id ?? message.id}`,
            eventType: event.event,
            occurredAt: message.occurredAt,
            resource: { type: 'email_mailbox', providerId: message.to },
            payload: {
              kind: 'messaging.inbound_message',
              channel: 'EMAIL',
              providerConversationId: message.from,
              providerMessageId: message.id,
              body: bodyText,
              ...(message.occurredAt ? { sentAt: message.occurredAt } : {}),
            },
          }),
        );
      } else {
        const status =
          event.event === 'email.read'
            ? 'READ'
            : event.event === 'email.delivered'
              ? 'DELIVERED'
              : event.event === 'email.sent'
                ? 'SENT'
                : 'FAILED';
        push(
          webhookEnvelopeSchema.parse({
            deliveryId: `email:${event.event}:${event.id ?? event.messageId}`,
            eventType: event.event,
            occurredAt: event.occurredAt,
            resource: { type: 'email_mailbox', providerId: event.mailbox ?? 'unknown' },
            payload: {
              kind: 'messaging.delivery_receipt',
              providerMessageId: event.messageId,
              status,
              ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
            },
          }),
        );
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
    manifest: emailManifest,
    messagingChannels: ['EMAIL'],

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
      const timestamp = Number(match[1]);
      if (Math.abs(Math.floor(now().getTime() / 1_000) - timestamp) > tolerance) return false;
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
      await fetchAccount({ settings, secretReference });
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      const started = Date.now();
      await fetchAccount({ settings, secretReference });
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const { settings: parsed, account } = await fetchAccount({ settings, secretReference });
      return [
        {
          assetType: 'email_mailbox',
          providerId: parsed.fromAddress,
          ...(parsed.fromName ? { name: parsed.fromName } : {}),
          state: 'ACTIVE',
          attributes: {
            ...(account.domain ? { domain: account.domain } : {}),
            ...(account.id ? { providerAccountId: account.id } : {}),
          },
        },
      ];
    },

    supportedActionTypes: EMAIL_SUPPORTED_ACTION_TYPES,

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      if (input.actionType !== 'email.message.send') {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const parsed = sendInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await sendEmail({
        settings: input.settings,
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        message: parsed.data,
      });
      return {
        providerActionId: providerMessageId,
        result: { providerMessageId, actionType: input.actionType },
        completedAt: now().toISOString(),
      };
    },

    async sendMessage(input: OutboundMessageRequest) {
      if (input.attachments.length > 0) {
        // Canonical attachments are platform storage keys; attachment email
        // needs a media-resolution step this increment does not claim.
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const settings = parseSettings(input.settings ?? {});
      const parsed = sendInputSchema.safeParse({
        to: input.providerConversationId,
        subject: settings.defaultSubject ?? 'New message',
        text: input.body,
      });
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await sendEmail({
        settings: input.settings ?? {},
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        message: parsed.data,
      });
      return { providerMessageId, acceptedAt: now().toISOString() };
    },
  };
}
