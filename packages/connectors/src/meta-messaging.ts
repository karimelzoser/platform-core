import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectorManifest } from '@platform/contracts';
import { z } from 'zod';
import type {
  InboundMessagingWebhook,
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
 * Shared real Meta Graph messaging core for the Instagram Messaging and
 * Messenger Platform adapters (workstream 7, second increment). Mirrors the
 * WhatsApp Cloud API adapter's contract:
 *
 * - per-connection credential bundle `{accessToken, appSecret, verifyToken?}`
 *   resolved through the protected {@link SecretResolver} at provider-call
 *   time only, from a typed `secret://` reference; nothing is stored,
 *   logged, audited or returned;
 * - text sends through the canonical outbound path and text/attachment
 *   sends through typed provider actions, so every send is a committed,
 *   idempotency-keyed ledger entry before any network call (the worker
 *   invokes this adapter post-commit);
 * - `X-Hub-Signature-256` verification with the per-connection app secret
 *   and the `hub.challenge` handshake with the per-connection verify token;
 * - bounded error/rate-limit mapping; raw provider detail never escapes.
 *
 * These adapters implement multi-event
 * fan-out: `identifyWebhooks`/`normalizeWebhooks` return one bounded
 * envelope per actionable event (inbound message, postback, and one
 * delivery receipt per delivered message id), so ingress persists one
 * deduped delivery row per event. Echoes, read watermarks (no message id
 * to attach a canonical receipt to) and other non-actionable events are
 * skipped; a verified delivery with no actionable event fans out to zero
 * rows instead of failing verification.
 *
 * Honest limits (staging certification still owed — no real Meta
 * credentials were available when this was built): contract tests use
 * synthetic recorded-shape fixtures, not captured production traffic.
 * Meta offers no send idempotency key, so a retry after an ambiguous
 * network failure can duplicate a message. OAuth/Embedded Signup, webhook
 * subscription management, media upload, conversation-window/tag policy
 * beyond `RESPONSE`/`UPDATE`, and handover protocol are not implemented
 * and are not claimed in the manifests.
 */

export interface MetaMessagingConnectorOptions {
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

export interface MetaMessagingAdapterConfig {
  manifest: ConnectorManifest;
  /** Delivery-id / event-type prefix, e.g. `instagram` or `messenger`. */
  eventPrefix: string;
  channel: InboundMessagingWebhook['channel'];
  /** Webhook `object` literal: `instagram` or `page`. */
  webhookObject: string;
  /** Settings key holding the sending asset id (IG account id / Page id). */
  assetIdSetting: string;
  /** Canonical resource/asset type, e.g. `instagram_account`. */
  assetType: string;
  /** Graph fields requested for validate/health/discovery. */
  assetFields: string;
  /** Provider text length limit enforced before any network call. */
  textMaxLength: number;
  attachmentTypes: readonly string[];
  /** Messenger requires `messaging_type`; Instagram omits it. */
  includeMessagingType: boolean;
  /** Messenger echoes a bounded `message.metadata` correlation hash. */
  includeMetadata: boolean;
  sendTextActionType: string;
  sendAttachmentActionType: string;
}

const credentialBundleSchema = z
  .object({
    accessToken: z.string().min(1).max(4_096),
    appSecret: z.string().min(1).max(4_096),
    verifyToken: z.string().min(1).max(512).optional(),
  })
  .strict();

type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const assetIdSchema = z.string().regex(/^\d{5,32}$/u);

const settingsSchema = z.object({
  graphApiVersion: z
    .string()
    .regex(/^v\d{1,3}\.\d{1,3}$/u)
    .default('v21.0'),
  webhookTimestampToleranceSeconds: z.number().int().min(60).max(604_800).optional(),
});

interface ParsedSettings {
  assetId: string;
  graphApiVersion: string;
  webhookTimestampToleranceSeconds?: number;
}

const recipientSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[A-Za-z0-9._-]+$/u);

const metaSendResponseSchema = z.object({
  recipient_id: z.string().min(1).max(500).optional(),
  message_id: z.string().min(1).max(500),
});

const metaAssetSchema = z.object({
  id: z.string().min(1).max(500),
  name: z.string().min(1).max(500).optional(),
  username: z.string().min(1).max(500).optional(),
});

const metaErrorSchema = z.object({
  error: z.object({
    code: z.number().int().optional(),
    error_subcode: z.number().int().optional(),
    type: z.string().max(128).optional(),
  }),
});

const messagingEventSchema = z.object({
  sender: z.object({ id: z.string().min(1).max(500) }),
  recipient: z.object({ id: z.string().min(1).max(500) }),
  timestamp: z.number().int().nonnegative().optional(),
  message: z
    .object({
      mid: z.string().min(1).max(500),
      text: z.string().min(1).max(20_000).optional(),
      is_echo: z.boolean().optional(),
      quick_reply: z.object({ payload: z.string().min(1).max(1_000) }).optional(),
      attachments: z
        .array(
          z.object({
            type: z.string().min(1).max(64),
            payload: z.object({ url: z.string().max(2_048).optional() }).optional(),
          }),
        )
        .max(20)
        .optional(),
    })
    .optional(),
  delivery: z
    .object({
      mids: z.array(z.string().min(1).max(500)).max(100).optional(),
      watermark: z.number().int().nonnegative().optional(),
    })
    .optional(),
  read: z.object({ watermark: z.number().int().nonnegative().optional() }).optional(),
  postback: z
    .object({
      mid: z.string().min(1).max(500).optional(),
      title: z.string().min(1).max(1_000).optional(),
      payload: z.string().min(1).max(1_000).optional(),
    })
    .optional(),
});

type MessagingEvent = z.infer<typeof messagingEventSchema>;

function webhookSchema(objectLiteral: string) {
  return z.object({
    object: z.literal(objectLiteral),
    entry: z
      .array(
        z.object({
          id: z.string().min(1).max(500),
          messaging: z.array(messagingEventSchema).max(100).optional(),
        }),
      )
      .min(1)
      .max(100),
  });
}

const signatureHeader = 'x-hub-signature-256';
const maximumProviderResponseBytes = 1_048_576;
const maximumActionInputBytes = 16_384;
/** Hard fan-out bound per delivery; beyond it the payload is rejected. */
export const MAXIMUM_META_WEBHOOK_FANOUT = 200;

function fixedTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function occurredAt(timestampMs: number | undefined): string | undefined {
  if (timestampMs === undefined) return undefined;
  const date = new Date(timestampMs);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
}

/** Bounded mapping of Meta error codes to canonical connector errors. */
function mapMetaError(status: number, body: unknown, retryAfter: string | null): ConnectorError {
  const retryAfterSeconds = parseRetryAfter(retryAfter);
  const code = metaErrorSchema.safeParse(body).data?.error.code;
  if (status === 429 || (code !== undefined && [4, 17, 32, 613, 80004, 130429].includes(code))) {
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

export function createMetaMessagingConnector(
  config: MetaMessagingAdapterConfig,
  options: MetaMessagingConnectorOptions,
): MessagingConnector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());
  const baseUrl = (options.graphApiBaseUrl ?? 'https://graph.facebook.com').replace(/\/+$/u, '');
  const parsedBase = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(loopback && parsedBase.protocol === 'http:')) {
    throw new Error('Meta Graph API base URL must be HTTPS');
  }
  const schema = webhookSchema(config.webhookObject);

  const sendTextInputSchema = z
    .object({
      recipientId: recipientSchema,
      body: z.string().min(1).max(config.textMaxLength),
      ...(config.includeMessagingType
        ? { messagingType: z.enum(['RESPONSE', 'UPDATE']).optional() }
        : {}),
    })
    .strict();

  const sendAttachmentInputSchema = z
    .object({
      recipientId: recipientSchema,
      attachmentType: z.enum(config.attachmentTypes as [string, ...string[]]),
      url: z.url().max(2_048),
      ...(config.includeMessagingType
        ? {
            messagingType: z.enum(['RESPONSE', 'UPDATE']).optional(),
            isReusable: z.boolean().optional(),
          }
        : {}),
    })
    .strict()
    .refine((value) => value.url.startsWith('https://'), {
      message: 'Attachment URL must be HTTPS',
    });

  function parseSettings(settings: Record<string, unknown>): ParsedSettings {
    const assetId = assetIdSchema.safeParse(settings[config.assetIdSetting]);
    const rest = settingsSchema.safeParse(settings);
    // Strict per-adapter settings: only the asset id plus the shared keys.
    const allowed = new Set([
      config.assetIdSetting,
      'graphApiVersion',
      'webhookTimestampToleranceSeconds',
      ...(config.assetIdSetting === 'instagramAccountId' ? ['pageId'] : []),
    ]);
    const hasUnknownKey = Object.keys(settings).some((key) => !allowed.has(key));
    const pageIdValid =
      settings['pageId'] === undefined || assetIdSchema.safeParse(settings['pageId']).success;
    if (!assetId.success || !rest.success || hasUnknownKey || !pageIdValid) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    return {
      assetId: assetId.data,
      graphApiVersion: rest.data.graphApiVersion,
      ...(rest.data.webhookTimestampToleranceSeconds === undefined
        ? {}
        : { webhookTimestampToleranceSeconds: rest.data.webhookTimestampToleranceSeconds }),
    };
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
    settings: ParsedSettings;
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
    recipientId: string;
    message: Record<string, unknown>;
    messagingType?: string;
  }): Promise<{ providerMessageId: string }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const decoded = await graphRequest({
      settings,
      bundle,
      method: 'POST',
      path: `${settings.assetId}/messages`,
      body: {
        recipient: { id: input.recipientId },
        ...(config.includeMessagingType
          ? { messaging_type: input.messagingType ?? 'RESPONSE' }
          : {}),
        message: {
          ...input.message,
          ...(config.includeMetadata
            ? {
                metadata: `platform:${createHash('sha256').update(input.idempotencyKey).digest('hex')}`,
              }
            : {}),
        },
      },
    });
    const parsed = metaSendResponseSchema.safeParse(decoded);
    if (!parsed.success) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
    return { providerMessageId: parsed.data.message_id };
  }

  async function fetchAsset(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<{ settings: ParsedSettings; asset: z.infer<typeof metaAssetSchema> }> {
    const settings = parseSettings(input.settings);
    const bundle = await resolveBundle(input.secretReference);
    const decoded = await graphRequest({
      settings,
      bundle,
      method: 'GET',
      path: `${settings.assetId}?fields=${config.assetFields}`,
    });
    const asset = metaAssetSchema.safeParse(decoded);
    if (!asset.success || asset.data.id !== settings.assetId) {
      throw new ConnectorError('AUTHENTICATION_FAILED', false);
    }
    return { settings, asset: asset.data };
  }

  function inboundEnvelope(
    entryId: string,
    event: MessagingEvent,
    providerMessageId: string,
    body: string,
    kind: 'message' | 'postback',
  ): WebhookEnvelope {
    return webhookEnvelopeSchema.parse({
      deliveryId: `${config.eventPrefix}:${entryId}:${kind}:${providerMessageId}`,
      eventType: `${config.eventPrefix}.message.received`,
      occurredAt: occurredAt(event.timestamp),
      resource: { type: config.assetType, providerId: event.recipient.id },
      payload: {
        kind: 'messaging.inbound_message',
        channel: config.channel,
        providerConversationId: event.sender.id,
        providerMessageId,
        body,
        sentAt: occurredAt(event.timestamp),
      },
    });
  }

  function normalizeWebhooks(body: unknown): WebhookEnvelope[] {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const envelopes: WebhookEnvelope[] = [];
    const seen = new Set<string>();
    const push = (envelope: WebhookEnvelope): void => {
      if (seen.has(envelope.deliveryId)) return;
      seen.add(envelope.deliveryId);
      envelopes.push(envelope);
      if (envelopes.length > MAXIMUM_META_WEBHOOK_FANOUT) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
    };
    for (const entry of parsed.data.entry) {
      for (const event of entry.messaging ?? []) {
        if (event.message && !event.message.is_echo) {
          const message = event.message;
          const attachmentType = message.attachments?.[0]?.type;
          const body =
            message.text ??
            (attachmentType
              ? `[${config.eventPrefix} ${/^[a-z_]{1,32}$/u.test(attachmentType) ? attachmentType : 'media'} attachment]`
              : undefined);
          // Text/attachment-less messages (e.g. reactions) are not
          // actionable canonical inbound messages; the raw payload stays
          // in the delivery ledger.
          if (body) push(inboundEnvelope(entry.id, event, message.mid, body, 'message'));
        } else if (event.postback) {
          const body = event.postback.title ?? event.postback.payload;
          if (body) {
            const providerMessageId =
              event.postback.mid ?? `postback:${event.sender.id}:${String(event.timestamp ?? 0)}`;
            push(inboundEnvelope(entry.id, event, providerMessageId, body, 'postback'));
          }
        } else if (event.delivery?.mids) {
          for (const mid of event.delivery.mids) {
            push(
              webhookEnvelopeSchema.parse({
                deliveryId: `${config.eventPrefix}:${entry.id}:delivery:${mid}`,
                eventType: `${config.eventPrefix}.message.delivered`,
                occurredAt: occurredAt(event.delivery.watermark ?? event.timestamp),
                resource: { type: config.assetType, providerId: event.recipient.id },
                payload: {
                  kind: 'messaging.delivery_receipt',
                  providerMessageId: mid,
                  status: 'DELIVERED',
                  occurredAt: occurredAt(event.delivery.watermark ?? event.timestamp),
                },
              }),
            );
          }
        }
        // Echoes, read watermarks and other event kinds are deliberately
        // not actionable canonical events (see module note).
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
    manifest: config.manifest,
    messagingChannels: [config.channel],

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
      // per-event delivery-dedupe ledger. Operators may additionally bound
      // payload timestamp age per connection.
      const tolerance = settings
        ? settingsSchema.partial().safeParse(settings).data?.webhookTimestampToleranceSeconds
        : undefined;
      if (tolerance === undefined) return true;
      return payloadTimestampWithinTolerance(rawBody, tolerance, now(), schema);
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
      await fetchAsset({ settings, secretReference });
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      const started = Date.now();
      await fetchAsset({ settings, secretReference });
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const { asset } = await fetchAsset({ settings, secretReference });
      const name = asset.name ?? asset.username;
      return [
        {
          assetType: config.assetType,
          providerId: asset.id,
          ...(name ? { name } : {}),
          state: 'ACTIVE',
          attributes: {
            ...(asset.username ? { username: asset.username } : {}),
          },
        },
      ];
    },

    supportedActionTypes: [config.sendTextActionType, config.sendAttachmentActionType],

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      let recipientId: string;
      let message: Record<string, unknown>;
      let messagingType: string | undefined;
      if (input.actionType === config.sendTextActionType) {
        const parsed = sendTextInputSchema.safeParse(input.input);
        if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
        recipientId = parsed.data.recipientId;
        message = { text: parsed.data.body };
        messagingType = (parsed.data as { messagingType?: string }).messagingType;
      } else if (input.actionType === config.sendAttachmentActionType) {
        const parsed = sendAttachmentInputSchema.safeParse(input.input);
        if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
        recipientId = parsed.data.recipientId;
        const data = parsed.data as {
          attachmentType: string;
          url: string;
          messagingType?: string;
          isReusable?: boolean;
        };
        message = {
          attachment: {
            type: data.attachmentType,
            payload: {
              url: data.url,
              ...(data.isReusable === undefined ? {} : { is_reusable: data.isReusable }),
            },
          },
        };
        messagingType = data.messagingType;
      } else {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const { providerMessageId } = await sendProviderMessage({
        settings: input.settings,
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        recipientId,
        message,
        ...(messagingType === undefined ? {} : { messagingType }),
      });
      return {
        providerActionId: providerMessageId,
        result: { providerMessageId, actionType: input.actionType },
        completedAt: now().toISOString(),
      };
    },

    async sendMessage(input: OutboundMessageRequest) {
      if (input.attachments.length > 0) {
        // Canonical attachments are platform storage keys, not public Meta
        // attachment URLs. Attachment sends go through the typed
        // send_attachment provider action instead of guessing.
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      const parsed = sendTextInputSchema.safeParse({
        recipientId: input.providerConversationId,
        body: input.body,
      });
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const { providerMessageId } = await sendProviderMessage({
        settings: input.settings ?? {},
        secretReference: input.secretReference,
        idempotencyKey: input.idempotencyKey,
        recipientId: parsed.data.recipientId,
        message: { text: parsed.data.body },
      });
      return { providerMessageId, acceptedAt: now().toISOString() };
    },
  };
}

function payloadTimestampWithinTolerance(
  rawBody: Uint8Array,
  toleranceSeconds: number,
  current: Date,
  schema: ReturnType<typeof webhookSchema>,
): boolean {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    return false;
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) return false;
  const timestamps: number[] = [];
  for (const entry of parsed.data.entry) {
    for (const event of entry.messaging ?? []) {
      if (event.timestamp !== undefined) timestamps.push(event.timestamp);
    }
  }
  if (timestamps.length === 0) return false;
  const nowMs = current.getTime();
  // Reject stale replays and implausibly future-dated payloads alike.
  return timestamps.every((timestamp) => Math.abs(nowMs - timestamp) <= toleranceSeconds * 1_000);
}
