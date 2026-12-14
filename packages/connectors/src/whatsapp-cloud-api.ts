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
 * Real WhatsApp Cloud API adapter (workstream 7, first production adapter).
 *
 * This is separate from `development-whatsapp-cloud-api.ts`, which remains a
 * development-only fixture with a publicly known secret. This adapter:
 *
 * - resolves the per-connection credential bundle through the protected
 *   {@link SecretResolver} at provider-call time only; no secret is stored,
 *   logged, audited or returned;
 * - sends text messages through the canonical outbound path and
 *   text/template/media messages through typed provider actions, so every
 *   send is a committed, idempotency-keyed ledger entry before any network
 *   call happens (the worker invokes this adapter post-commit);
 * - verifies Meta's `X-Hub-Signature-256` HMAC with the per-connection app
 *   secret and answers the `hub.challenge` subscription handshake with the
 *   per-connection verify token;
 * - normalizes inbound messages and delivery receipts into the canonical
 *   messaging shapes and maps provider failures to bounded
 *   {@link ConnectorError} codes (raw provider messages never escape).
 *
 * Credential bundle: the resolved secret value is a JSON object
 * `{ "accessToken": "…", "appSecret": "…", "verifyToken": "…" }`
 * (`verifyToken` only needed for the subscription handshake). One reference
 * per connection keeps rotation atomic: store the new bundle under a new
 * versioned reference, rotate the connection, then revoke the old version.
 *
 * Honest limits of this increment (staging certification still owed — no
 * real Meta credentials were available when this was built):
 * - Meta offers no idempotency key for message sends. The provider-action /
 *   outbound ledgers claim work before calling, and
 *   `biz_opaque_callback_data` carries a hash of the platform idempotency
 *   key for receipt correlation, but a retry after an ambiguous network
 *   failure can still duplicate a WhatsApp message.
 * - Multi-event webhook fan-out (parity with Instagram/Messenger): one
 *   delivery carrying several actionable events identifies/normalizes one
 *   bounded envelope per event (inbound message or status receipt), so
 *   ingress persists one deduped delivery row per event. Non-`messages`
 *   fields and unknown statuses are not actionable; a verified delivery
 *   with no actionable event fans out to zero rows.
 * - Webhook subscription management (WABA `subscribed_apps`), template
 *   lifecycle, media upload and Embedded Signup/OAuth are not implemented;
 *   the manifest does not claim them.
 */

export const WHATSAPP_CLOUD_API_CONNECTOR_KEY = 'whatsapp-cloud-api';

export const WHATSAPP_CLOUD_API_SUPPORTED_ACTION_TYPES = [
  'whatsapp.message.send_text',
  'whatsapp.message.send_template',
  'whatsapp.message.send_media',
] as const;

export const whatsappCloudApiManifest: ConnectorManifest = {
  key: WHATSAPP_CLOUD_API_CONNECTOR_KEY,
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
    required: ['phoneNumberId'],
    properties: {
      phoneNumberId: { type: 'string' },
      whatsappBusinessAccountId: { type: 'string' },
      graphApiVersion: { type: 'string', pattern: '^v[0-9]+\\.[0-9]+$' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
    },
    additionalProperties: false,
  },
};

const settingsSchema = z
  .object({
    phoneNumberId: z.string().regex(/^\d{5,32}$/u),
    whatsappBusinessAccountId: z
      .string()
      .regex(/^\d{5,32}$/u)
      .optional(),
    graphApiVersion: z
      .string()
      .regex(/^v\d{1,3}\.\d{1,3}$/u)
      .default('v21.0'),
    webhookTimestampToleranceSeconds: z.number().int().min(60).max(604_800).optional(),
  })
  .strict();

type WhatsAppSettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({
    accessToken: z.string().min(1).max(4_096),
    appSecret: z.string().min(1).max(4_096),
    verifyToken: z.string().min(1).max(512).optional(),
  })
  .strict();

type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const recipientSchema = z
  .string()
  .trim()
  .regex(/^\+?[1-9]\d{6,14}$/u)
  .transform((value) => value.replace(/^\+/u, ''));

const sendTextInputSchema = z
  .object({
    to: recipientSchema,
    body: z.string().min(1).max(4_096),
    previewUrl: z.boolean().optional(),
  })
  .strict();

const sendTemplateInputSchema = z
  .object({
    to: recipientSchema,
    templateName: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-z0-9_]+$/u),
    languageCode: z
      .string()
      .min(2)
      .max(6)
      .refine((value) => {
        const [language, region, ...rest] = value.split('_');
        return (
          rest.length === 0 &&
          language !== undefined &&
          /^[a-z]+$/u.test(language) &&
          (region === undefined || /^[A-Z][A-Z]$/u.test(region))
        );
      }),
    components: z
      .array(
        z
          .object({
            type: z.enum(['header', 'body', 'button']),
            subType: z.string().min(1).max(64).optional(),
            index: z
              .string()
              .regex(/^\d{1,3}$/u)
              .optional(),
            parameters: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();

const sendMediaInputSchema = z
  .object({
    to: recipientSchema,
    mediaType: z.enum(['image', 'document', 'audio', 'video', 'sticker']),
    mediaId: z.string().min(1).max(512).optional(),
    link: z.url().max(2_048).optional(),
    caption: z.string().min(1).max(1_024).optional(),
    filename: z.string().min(1).max(255).optional(),
  })
  .strict()
  .refine((value) => (value.mediaId === undefined) !== (value.link === undefined), {
    message: 'Exactly one of mediaId or link is required',
  })
  .refine((value) => value.link === undefined || value.link.startsWith('https://'), {
    message: 'Media link must be HTTPS',
  });

const metaSendResponseSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1).max(500) })).min(1),
});

const metaPhoneNumberSchema = z.object({
  id: z.string().min(1).max(500),
  display_phone_number: z.string().min(1).max(64).optional(),
  verified_name: z.string().min(1).max(255).optional(),
  quality_rating: z.string().min(1).max(64).optional(),
});

const metaErrorSchema = z.object({
  error: z.object({
    code: z.number().int().optional(),
    error_subcode: z.number().int().optional(),
    type: z.string().max(128).optional(),
  }),
});

const metaWebhookSchema = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z
    .array(
      z.object({
        id: z.string().min(1).max(500),
        changes: z
          .array(
            z.object({
              field: z.string().min(1).max(128),
              value: z.object({
                metadata: z
                  .object({ phone_number_id: z.string().min(1).max(500).optional() })
                  .optional(),
                messages: z
                  .array(
                    z.object({
                      id: z.string().min(1).max(500),
                      from: z.string().min(1).max(500),
                      timestamp: z.string().regex(/^\d+$/u).optional(),
                      type: z.string().min(1).max(64),
                      text: z.object({ body: z.string().min(1).max(20_000) }).optional(),
                      image: z.object({ caption: z.string().max(20_000).optional() }).optional(),
                      video: z.object({ caption: z.string().max(20_000).optional() }).optional(),
                      document: z
                        .object({
                          caption: z.string().max(20_000).optional(),
                          filename: z.string().max(255).optional(),
                        })
                        .optional(),
                      interactive: z
                        .object({
                          button_reply: z
                            .object({ title: z.string().min(1).max(1_024) })
                            .optional(),
                          list_reply: z.object({ title: z.string().min(1).max(1_024) }).optional(),
                        })
                        .optional(),
                    }),
                  )
                  .max(100)
                  .optional(),
                statuses: z
                  .array(
                    z.object({
                      id: z.string().min(1).max(500),
                      status: z.string().min(1).max(64),
                      timestamp: z.string().regex(/^\d+$/u).optional(),
                      errors: z
                        .array(
                          z.object({
                            code: z.number().int().optional(),
                            title: z.string().min(1).max(2_000).optional(),
                          }),
                        )
                        .max(10)
                        .optional(),
                    }),
                  )
                  .max(100)
                  .optional(),
              }),
            }),
          )
          .max(100),
      }),
    )
    .min(1)
    .max(100),
});

export interface WhatsAppCloudApiConnectorOptions {
  secretResolver: SecretResolver;
  /** Injectable transport for contract tests; defaults to global fetch. */
  fetch?: typeof fetch;
  /**
   * Operator-controlled Graph API origin override (staging/proxy). Never
   * taken from tenant settings. Must be HTTPS (loopback HTTP allowed for
   * local contract testing).
   */
  graphApiBaseUrl?: string;
  requestTimeoutMs?: number;
  now?: () => Date;
}

const signatureHeader = 'x-hub-signature-256';
const maximumProviderResponseBytes = 1_048_576;
const maximumActionInputBytes = 16_384;
/** Hard fan-out bound per delivery; beyond it the payload is rejected. */
export const MAXIMUM_WHATSAPP_WEBHOOK_FANOUT = 200;

function fixedTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function occurredAt(timestamp: string | undefined): string | undefined {
  if (!timestamp) return undefined;
  const milliseconds = Number(timestamp) * 1_000;
  return Number.isSafeInteger(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
}

function parseSettings(settings: Record<string, unknown>): WhatsAppSettings {
  const parsed = settingsSchema.safeParse(settings);
  if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
  return parsed.data;
}

function callbackData(idempotencyKey: string): string {
  return `platform:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}

/** Bounded mapping of Meta error codes to canonical connector errors. */
function mapMetaError(status: number, body: unknown, retryAfter: string | null): ConnectorError {
  const retryAfterSeconds = parseRetryAfter(retryAfter);
  const code = metaErrorSchema.safeParse(body).data?.error.code;
  if (
    status === 429 ||
    (code !== undefined && [4, 17, 32, 613, 80007, 130429, 131056].includes(code))
  ) {
    return new ConnectorError('RATE_LIMITED', true, retryAfterSeconds);
  }
  if (
    status === 401 ||
    status === 403 ||
    (code !== undefined && [10, 102, 190, 200, 294].includes(code))
  ) {
    return new ConnectorError('AUTHENTICATION_FAILED', false);
  }
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', true, retryAfterSeconds);
  if (status >= 400) return new ConnectorError('INVALID_REQUEST', false);
  return new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
}

export function createWhatsAppCloudApiConnector(
  options: WhatsAppCloudApiConnectorOptions,
): MessagingConnector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());
  const baseUrl = (options.graphApiBaseUrl ?? 'https://graph.facebook.com').replace(/\/+$/u, '');
  const parsedBase = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(loopback && parsedBase.protocol === 'http:')) {
    throw new Error('WhatsApp Graph API base URL must be HTTPS');
  }

  async function resolveBundle(secretReference: string | undefined): Promise<CredentialBundle> {
    if (!secretReference) throw new ConnectorError('AUTHENTICATION_FAILED', false);
    // Typed-reference validation first: a raw token stored by mistake is
    // rejected here instead of being sent to the provider.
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

  async function graphRequest(input: {
    settings: WhatsAppSettings;
    bundle: CredentialBundle;
    method: 'GET' | 'POST';
    path: string;
    body?: Record<string, unknown>;
  }): Promise<unknown> {
    let response: Response;
    try {
      response = await transport(`${baseUrl}/${input.settings.graphApiVersion}/${input.path}`, {
        method: input.method,
        headers: {
          authorization: `Bearer ${input.bundle.accessToken}`,
          ...(input.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Network failure / timeout: retryable, no provider detail escapes.
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    const text = await response.text().catch(() => '');
    if (text.length > maximumProviderResponseBytes) {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    let decoded: unknown;
    try {
      decoded = text === '' ? undefined : JSON.parse(text);
    } catch {
      decoded = undefined;
    }
    if (!response.ok) {
      throw mapMetaError(response.status, decoded, response.headers.get('retry-after'));
    }
    return decoded;
  }

  async function sendProviderMessage(input: {
    settings: Record<string, unknown>;
    secretReference: string | undefined;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<{ providerMessageId: string }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const decoded = await graphRequest({
      settings,
      bundle,
      method: 'POST',
      path: `${settings.phoneNumberId}/messages`,
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...input.payload,
        biz_opaque_callback_data: callbackData(input.idempotencyKey),
      },
    });
    const parsed = metaSendResponseSchema.safeParse(decoded);
    const messageId = parsed.success ? parsed.data.messages[0]?.id : undefined;
    if (!messageId) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
    return { providerMessageId: messageId };
  }

  async function fetchPhoneNumber(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<{ settings: WhatsAppSettings; phone: z.infer<typeof metaPhoneNumberSchema> }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const decoded = await graphRequest({
      settings,
      bundle,
      method: 'GET',
      path: `${settings.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`,
    });
    const phone = metaPhoneNumberSchema.safeParse(decoded);
    if (!phone.success || phone.data.id !== settings.phoneNumberId) {
      throw new ConnectorError('AUTHENTICATION_FAILED', false);
    }
    return { settings, phone: phone.data };
  }

  function normalizeWebhooks(body: unknown): WebhookEnvelope[] {
    const parsed = metaWebhookSchema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const envelopes: WebhookEnvelope[] = [];
    const seen = new Set<string>();
    const push = (envelope: WebhookEnvelope): void => {
      if (seen.has(envelope.deliveryId)) return;
      seen.add(envelope.deliveryId);
      envelopes.push(envelope);
      if (envelopes.length > MAXIMUM_WHATSAPP_WEBHOOK_FANOUT) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
    };
    const states = {
      sent: 'SENT',
      delivered: 'DELIVERED',
      read: 'READ',
      failed: 'FAILED',
    } as const;
    for (const entry of parsed.data.entry) {
      for (const change of entry.changes) {
        if (change.field !== 'messages') continue;
        const phoneNumberId = change.value.metadata?.phone_number_id ?? entry.id;
        for (const message of change.value.messages ?? []) {
          push(
            webhookEnvelopeSchema.parse({
              deliveryId: `whatsapp:${entry.id}:message:${message.id}`,
              eventType: 'whatsapp.message.received',
              occurredAt: occurredAt(message.timestamp),
              resource: { type: 'whatsapp_phone_number', providerId: phoneNumberId },
              payload: {
                kind: 'messaging.inbound_message',
                channel: 'WHATSAPP',
                providerConversationId: message.from,
                providerMessageId: message.id,
                body: inboundBody(message),
                sentAt: occurredAt(message.timestamp),
              },
            }),
          );
        }
        for (const status of change.value.statuses ?? []) {
          if (!(status.status in states)) continue;
          const failure = status.errors?.[0];
          push(
            webhookEnvelopeSchema.parse({
              deliveryId: `whatsapp:${entry.id}:status:${status.id}:${status.status}`,
              eventType: 'whatsapp.message.status',
              occurredAt: occurredAt(status.timestamp),
              resource: { type: 'whatsapp_phone_number', providerId: phoneNumberId },
              payload: {
                kind: 'messaging.delivery_receipt',
                providerMessageId: status.id,
                status: states[status.status as keyof typeof states],
                occurredAt: occurredAt(status.timestamp),
                ...(failure
                  ? {
                      error: [
                        failure.code === undefined ? undefined : `code ${String(failure.code)}`,
                        failure.title,
                      ]
                        .filter(Boolean)
                        .join(': ')
                        .slice(0, 2_000),
                    }
                  : {}),
              },
            }),
          );
        }
      }
    }
    return envelopes;
  }

  function firstEnvelope(body: unknown): WebhookEnvelope {
    const envelope = normalizeWebhooks(body)[0];
    if (!envelope) throw new ConnectorError('INVALID_REQUEST', false);
    return envelope;
  }

  function inboundBody(
    message: NonNullable<
      z.infer<typeof metaWebhookSchema>['entry'][number]['changes'][number]['value']['messages']
    >[number],
  ): string {
    if (message.text?.body) return message.text.body;
    const interactive =
      message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title;
    if (interactive) return interactive;
    const caption = message.image?.caption ?? message.video?.caption ?? message.document?.caption;
    if (caption) return caption;
    // Bounded marker for media/unsupported inbound types; the raw payload is
    // retained in the delivery ledger for later media handling.
    return `[whatsapp ${message.type} message]`;
  }

  return {
    manifest: whatsappCloudApiManifest,
    messagingChannels: ['WHATSAPP'],

    async verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const provided = headers.get(signatureHeader);
      if (!provided || !secretReference) return false;
      let bundle: CredentialBundle;
      try {
        bundle = await resolveBundle(secretReference);
      } catch {
        // Fail closed: an unresolvable per-connection secret never verifies.
        return false;
      }
      const expected = `sha256=${createHmac('sha256', bundle.appSecret).update(rawBody).digest('hex')}`;
      if (!fixedTimeEquals(provided, expected)) return false;
      // Meta does not sign a timestamp header; replay defence is the
      // delivery-dedupe ledger. Operators may additionally bound payload
      // timestamp age per connection.
      const tolerance = settings
        ? settingsSchema.partial().safeParse(settings).data?.webhookTimestampToleranceSeconds
        : undefined;
      if (tolerance === undefined) return true;
      return payloadTimestampWithinTolerance(rawBody, tolerance, now());
    },

    async verifyWebhookChallenge({ query, secretReference }): Promise<string | null> {
      const challenge = query['hub.challenge'];
      const presented = query['hub.verify_token'];
      if (
        query['hub.mode'] !== 'subscribe' ||
        !challenge ||
        challenge.length > 512 ||
        !presented ||
        !secretReference
      ) {
        return null;
      }
      let bundle: CredentialBundle;
      try {
        bundle = await resolveBundle(secretReference);
      } catch {
        return null;
      }
      if (!bundle.verifyToken || !fixedTimeEquals(presented, bundle.verifyToken)) return null;
      return challenge;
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
      await fetchPhoneNumber({ settings, secretReference });
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      const started = Date.now();
      await fetchPhoneNumber({ settings, secretReference });
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const { settings: parsed, phone } = await fetchPhoneNumber({ settings, secretReference });
      const assets: ProviderAsset[] = [
        {
          assetType: 'whatsapp_phone_number',
          providerId: phone.id,
          ...(phone.display_phone_number ? { name: phone.display_phone_number } : {}),
          state: 'ACTIVE',
          attributes: {
            ...(phone.verified_name ? { verifiedName: phone.verified_name } : {}),
            ...(phone.quality_rating ? { qualityRating: phone.quality_rating } : {}),
          },
        },
      ];
      if (parsed.whatsappBusinessAccountId) {
        assets.push({
          assetType: 'whatsapp_business_account',
          providerId: parsed.whatsappBusinessAccountId,
          state: 'ACTIVE',
          attributes: {},
        });
      }
      return assets;
    },

    supportedActionTypes: WHATSAPP_CLOUD_API_SUPPORTED_ACTION_TYPES,

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      let payload: Record<string, unknown>;
      if (input.actionType === 'whatsapp.message.send_text') {
        const parsed = sendTextInputSchema.safeParse(input.input);
        if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
        payload = {
          to: parsed.data.to,
          type: 'text',
          text: {
            body: parsed.data.body,
            ...(parsed.data.previewUrl === undefined
              ? {}
              : { preview_url: parsed.data.previewUrl }),
          },
        };
      } else if (input.actionType === 'whatsapp.message.send_template') {
        const parsed = sendTemplateInputSchema.safeParse(input.input);
        if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
        payload = {
          to: parsed.data.to,
          type: 'template',
          template: {
            name: parsed.data.templateName,
            language: { code: parsed.data.languageCode },
            ...(parsed.data.components
              ? {
                  components: parsed.data.components.map((component) => ({
                    type: component.type,
                    ...(component.subType ? { sub_type: component.subType } : {}),
                    ...(component.index ? { index: component.index } : {}),
                    ...(component.parameters ? { parameters: component.parameters } : {}),
                  })),
                }
              : {}),
          },
        };
      } else if (input.actionType === 'whatsapp.message.send_media') {
        const parsed = sendMediaInputSchema.safeParse(input.input);
        if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
        payload = {
          to: parsed.data.to,
          type: parsed.data.mediaType,
          [parsed.data.mediaType]: {
            ...(parsed.data.mediaId ? { id: parsed.data.mediaId } : { link: parsed.data.link }),
            ...(parsed.data.caption ? { caption: parsed.data.caption } : {}),
            ...(parsed.data.filename ? { filename: parsed.data.filename } : {}),
          },
        };
      } else {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const { providerMessageId } = await sendProviderMessage({
        settings: input.settings,
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        payload,
      });
      return {
        providerActionId: providerMessageId,
        result: { providerMessageId, actionType: input.actionType },
        completedAt: now().toISOString(),
      };
    },

    async sendMessage(input: OutboundMessageRequest) {
      if (input.attachments.length > 0) {
        // Canonical attachments are platform storage keys, not Meta media
        // ids or public links. Media sends go through the typed
        // whatsapp.message.send_media provider action instead of guessing.
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const parsed = sendTextInputSchema.safeParse({
        to: input.providerConversationId,
        body: input.body,
      });
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await sendProviderMessage({
        settings: input.settings ?? {},
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        payload: { to: parsed.data.to, type: 'text', text: { body: parsed.data.body } },
      });
      return { providerMessageId, acceptedAt: now().toISOString() };
    },
  };
}

function payloadTimestampWithinTolerance(
  rawBody: Uint8Array,
  toleranceSeconds: number,
  current: Date,
): boolean {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    return false;
  }
  const parsed = metaWebhookSchema.safeParse(decoded);
  if (!parsed.success) return false;
  const timestamps: number[] = [];
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      for (const message of change.value.messages ?? []) {
        if (message.timestamp) timestamps.push(Number(message.timestamp));
      }
      for (const status of change.value.statuses ?? []) {
        if (status.timestamp) timestamps.push(Number(status.timestamp));
      }
    }
  }
  if (timestamps.length === 0) return false;
  const nowSeconds = Math.floor(current.getTime() / 1_000);
  // Reject stale replays and implausibly future-dated payloads alike.
  return timestamps.every(
    (timestamp) =>
      Number.isSafeInteger(timestamp) && Math.abs(nowSeconds - timestamp) <= toleranceSeconds,
  );
}
