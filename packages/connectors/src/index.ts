import { connectorManifestSchema, type ConnectorManifest } from '@platform/contracts';
import { outboundAttachmentSchema } from '@platform/media';
import { z } from 'zod';

export const connectorErrorCodeSchema = z.enum([
  'AUTHENTICATION_FAILED',
  'INVALID_REQUEST',
  'RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'UNSUPPORTED_OPERATION',
  'UNKNOWN_PROVIDER_FAILURE',
]);

export type ConnectorErrorCode = z.infer<typeof connectorErrorCodeSchema>;

/** A bounded error that provider adapters may safely return to worker policy. */
export class ConnectorError extends Error {
  public override readonly name = 'ConnectorError';
  public readonly retryAfterSeconds: number | null;

  public constructor(
    public readonly code: ConnectorErrorCode,
    public readonly retryable: boolean,
    retryAfterSeconds?: number,
  ) {
    super(code);
    this.retryAfterSeconds =
      typeof retryAfterSeconds === 'number' &&
      Number.isInteger(retryAfterSeconds) &&
      retryAfterSeconds >= 1 &&
      retryAfterSeconds <= 3_600
        ? retryAfterSeconds
        : null;
  }
}

export function toConnectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  return new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
}

export const webhookEnvelopeSchema = z.object({
  deliveryId: z.string().min(1),
  eventType: z.string().min(1),
  occurredAt: z.iso.datetime().optional(),
  resource: z.object({ type: z.string().min(1), providerId: z.string().min(1) }),
  payload: z.record(z.string(), z.unknown()),
});

export type WebhookEnvelope = z.infer<typeof webhookEnvelopeSchema>;

/**
 * The canonical payload an inbound messaging connector may emit. Raw provider
 * payloads stay in the delivery ledger; only this bounded shape reaches the
 * tenant messaging tables.
 */
export const inboundMessagingWebhookSchema = z.object({
  kind: z.literal('messaging.inbound_message'),
  channel: z.enum(['EMAIL', 'WHATSAPP', 'INSTAGRAM', 'MESSENGER', 'WEB_CHAT', 'API']),
  providerConversationId: z.string().min(1).max(500),
  providerMessageId: z.string().min(1).max(500),
  body: z.string().min(1).max(20_000),
  sentAt: z.iso.datetime().optional(),
  customerId: z.guid().optional(),
});

export type InboundMessagingWebhook = z.infer<typeof inboundMessagingWebhookSchema>;

export function parseInboundMessagingWebhook(
  envelope: WebhookEnvelope,
  allowedChannels?: readonly InboundMessagingWebhook['channel'][],
): InboundMessagingWebhook | undefined {
  const inbound = inboundMessagingWebhookSchema.safeParse(envelope.payload).data;
  if (!inbound) return undefined;
  if (allowedChannels && !allowedChannels.includes(inbound.channel)) return undefined;
  return inbound;
}

/** A provider acknowledgement for a previously dispatched outbound message. */
export const messagingDeliveryReceiptSchema = z.object({
  kind: z.literal('messaging.delivery_receipt'),
  providerMessageId: z.string().min(1).max(500),
  status: z.enum(['SENT', 'DELIVERED', 'READ', 'FAILED']),
  occurredAt: z.iso.datetime().optional(),
  error: z.string().min(1).max(2000).optional(),
});

export type MessagingDeliveryReceipt = z.infer<typeof messagingDeliveryReceiptSchema>;

export function parseMessagingDeliveryReceipt(
  envelope: WebhookEnvelope,
): MessagingDeliveryReceipt | undefined {
  return messagingDeliveryReceiptSchema.safeParse(envelope.payload).data;
}

/**
 * A connector-normalized, provider-verified communication consent event. The
 * worker records the authenticated webhook delivery as immutable evidence; a
 * browser or staff command cannot manufacture an opt-in state.
 */
export const verifiedConsentWebhookSchema = z.object({
  kind: z.literal('crm.communication_consent_verified'),
  customerId: z.guid(),
  channel: z.enum(['EMAIL', 'SMS', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM', 'PUSH']),
  providerConsentId: z.string().min(1).max(500),
  occurredAt: z.iso.datetime().optional(),
});

export type VerifiedConsentWebhook = z.infer<typeof verifiedConsentWebhookSchema>;

export function parseVerifiedConsentWebhook(
  envelope: WebhookEnvelope,
): VerifiedConsentWebhook | undefined {
  return verifiedConsentWebhookSchema.safeParse(envelope.payload).data;
}

/**
 * Canonical commerce sync command (connector increment 4). Commerce
 * adapters normalize provider order/product/customer payloads into this
 * bounded shape only — raw provider JSON never becomes canonical state and
 * adapters never write the database. The worker durably records each
 * command (deduplicated by `dedupeKey`, which binds provider, entity,
 * external id and a hash of the normalized data, so re-syncing an
 * unchanged external resource is an idempotent no-op) for the canonical
 * commerce/CRM command path. Money is integer minor units (2dp).
 */
const commerceMoneyMinorSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const commerceExternalIdSchema = z.string().min(1).max(500);
const commerceCommandBase = {
  kind: z.literal('commerce.sync_command'),
  provider: z.enum(['shopify', 'woocommerce']),
  externalId: commerceExternalIdSchema,
  dedupeKey: z.string().min(1).max(500),
  updatedAt: z.iso.datetime().optional(),
};

export const commerceSyncCommandSchema = z.discriminatedUnion('command', [
  z.object({
    ...commerceCommandBase,
    command: z.literal('product.upsert'),
    data: z.object({
      title: z.string().min(1).max(500),
      vendor: z.string().min(1).max(300).optional(),
      productType: z.string().min(1).max(300).optional(),
      status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']),
      variants: z
        .array(
          z.object({
            externalId: commerceExternalIdSchema,
            title: z.string().min(1).max(500),
            sku: z.string().min(1).max(300).optional(),
            priceMinor: commerceMoneyMinorSchema,
            // Optional: product payloads do not always carry a currency;
            // adapters set it only when known, never a guessed default.
            currency: z
              .string()
              .regex(/^[A-Z]{3}$/u)
              .optional(),
            inventoryQuantity: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
          }),
        )
        .min(1)
        .max(100),
    }),
  }),
  z.object({
    ...commerceCommandBase,
    command: z.literal('order.upsert'),
    data: z.object({
      orderNumber: z.string().min(1).max(200),
      currency: z.string().regex(/^[A-Z]{3}$/u),
      status: z.enum(['DRAFT', 'PENDING', 'CONFIRMED', 'CANCELLED', 'CLOSED']),
      financialStatus: z.enum([
        'PENDING',
        'AUTHORIZED',
        'PARTIALLY_PAID',
        'PAID',
        'PARTIALLY_REFUNDED',
        'REFUNDED',
        'VOIDED',
      ]),
      fulfillmentStatus: z.enum(['UNFULFILLED', 'PARTIAL', 'FULFILLED', 'CANCELLED']),
      totalMinor: commerceMoneyMinorSchema,
      shippingMinor: commerceMoneyMinorSchema,
      discountMinor: commerceMoneyMinorSchema,
      taxMinor: commerceMoneyMinorSchema,
      placedAt: z.iso.datetime().optional(),
      customerExternalId: commerceExternalIdSchema.optional(),
      lines: z
        .array(
          z.object({
            externalId: commerceExternalIdSchema.optional(),
            productExternalId: commerceExternalIdSchema.optional(),
            variantExternalId: commerceExternalIdSchema.optional(),
            sku: z.string().min(1).max(300).optional(),
            title: z.string().min(1).max(500),
            quantity: z.number().int().min(1).max(1_000_000),
            unitPriceMinor: commerceMoneyMinorSchema,
            discountMinor: commerceMoneyMinorSchema,
            taxMinor: commerceMoneyMinorSchema,
          }),
        )
        .max(100),
    }),
  }),
  z.object({
    ...commerceCommandBase,
    command: z.literal('customer.upsert'),
    data: z.object({
      email: z.email().max(500).optional(),
      firstName: z.string().min(1).max(150).optional(),
      lastName: z.string().min(1).max(150).optional(),
      displayName: z.string().min(1).max(300).optional(),
      phone: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    ...commerceCommandBase,
    command: z.literal('store.uninstalled'),
    data: z.object({}),
  }),
]);

export type CommerceSyncCommand = z.infer<typeof commerceSyncCommandSchema>;

export function parseCommerceSyncCommand(
  envelope: WebhookEnvelope,
): CommerceSyncCommand | undefined {
  return commerceSyncCommandSchema.safeParse(envelope.payload).data;
}

/**
 * Canonical carrier tracking event (connector increment 5). The generic
 * carrier adapter normalizes signed tracking webhooks into this bounded
 * shape only; the worker applies it to the canonical shipment matched
 * through the connection's carrier account (provider reference or
 * tracking number) and records a deduped outbox event either way.
 */
export const shippingTrackingEventSchema = z.object({
  kind: z.literal('shipping.tracking_event'),
  provider: z.literal('generic-carrier'),
  externalShipmentId: z.string().min(1).max(500).optional(),
  trackingNumber: z.string().min(1).max(300),
  status: z.enum([
    'LABEL_CREATED',
    'HANDED_OVER',
    'IN_TRANSIT',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'EXCEPTION',
    'RETURN_TO_SENDER',
    'RETURNED',
    'CANCELLED',
  ]),
  rawCode: z.string().min(1).max(300).optional(),
  description: z.string().min(1).max(4_000).optional(),
  locationName: z.string().min(1).max(500).optional(),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/u)
    .optional(),
  occurredAt: z.iso.datetime().optional(),
  dedupeKey: z.string().min(1).max(500),
});

export type ShippingTrackingEvent = z.infer<typeof shippingTrackingEventSchema>;

export function parseShippingTrackingEvent(
  envelope: WebhookEnvelope,
): ShippingTrackingEvent | undefined {
  return shippingTrackingEventSchema.safeParse(envelope.payload).data;
}

/**
 * Canonical payment status event (connector increment 5). Hosted
 * checkout only — this shape carries no card data by construction.
 * The worker applies it to the canonical payment matched through
 * commerce.provider_mappings (PAYMENT) when a mapping exists and
 * records a deduped outbox event either way for reconciliation.
 */
export const paymentStatusEventSchema = z.object({
  kind: z.literal('payment.status_event'),
  provider: z.literal('generic-payment'),
  externalPaymentId: z.string().min(1).max(500),
  status: z.enum([
    'PENDING',
    'AUTHORIZED',
    'CAPTURED',
    'FAILED',
    'VOIDED',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
  ]),
  amountMinor: commerceMoneyMinorSchema.optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/u)
    .optional(),
  reference: z.string().min(1).max(200).optional(),
  occurredAt: z.iso.datetime().optional(),
  dedupeKey: z.string().min(1).max(500),
});

export type PaymentStatusEvent = z.infer<typeof paymentStatusEventSchema>;

export function parsePaymentStatusEvent(envelope: WebhookEnvelope): PaymentStatusEvent | undefined {
  return paymentStatusEventSchema.safeParse(envelope.payload).data;
}

export const outboundMessageRequestSchema = z.object({
  connectionId: z.guid(),
  providerConversationId: z.string().min(1).max(500),
  idempotencyKey: z.string().min(1).max(256),
  body: z.string().min(1).max(20_000),
  attachments: z.array(outboundAttachmentSchema).max(10).default([]),
  /**
   * Per-connection routing for real adapters: bounded connection settings and
   * the opaque secret reference, resolved only at the provider-call boundary.
   * Development fixtures ignore both. Never a raw secret value.
   */
  settings: z.record(z.string(), z.unknown()).optional(),
  secretReference: z.string().min(1).max(500).optional(),
});

export type OutboundMessageRequest = z.infer<typeof outboundMessageRequestSchema>;

export const outboundMessageResultSchema = z.object({
  providerMessageId: z.string().min(1).max(500),
  acceptedAt: z.iso.datetime(),
});

export type OutboundMessageResult = z.infer<typeof outboundMessageResultSchema>;

export const providerAssetSchema = z.object({
  assetType: z.string().min(1).max(100),
  providerId: z.string().min(1).max(500),
  name: z.string().min(1).max(500).optional(),
  state: z.string().min(1).max(100).default('ACTIVE'),
  attributes: z.record(z.string(), z.unknown()).default({}),
});

export type ProviderAsset = z.infer<typeof providerAssetSchema>;

export const integrationSyncRequestSchema = z.object({
  connectionId: z.guid(),
  kind: z.enum(['INITIAL', 'INCREMENTAL', 'BACKFILL', 'RECONCILIATION', 'MANUAL']),
  cursor: z.record(z.string(), z.unknown()).default({}),
  settings: z.record(z.string(), z.unknown()).default({}),
  secretReference: z.string().min(1).max(500),
});

export type IntegrationSyncRequest = z.infer<typeof integrationSyncRequestSchema>;

export const integrationSyncResultSchema = z.object({
  cursor: z.record(z.string(), z.unknown()).default({}),
  pages: z.number().int().min(0).max(10_000),
  items: z.number().int().min(0).max(1_000_000),
  hasMore: z.boolean(),
  /**
   * Canonical commands normalized from this sync page (commerce adapters).
   * The worker records them durably in the same transaction as the sync
   * result; adapters themselves never write the database. Bounded per page.
   */
  commands: z.array(commerceSyncCommandSchema).max(500).default([]),
});

export type IntegrationSyncResult = z.infer<typeof integrationSyncResultSchema>;

export const webhookSubscriptionRequestSchema = z.object({
  connectionId: z.guid(),
  callbackUrl: z.url().max(2_000),
  settings: z.record(z.string(), z.unknown()).default({}),
  secretReference: z.string().min(1).max(500),
});

export type WebhookSubscriptionRequest = z.infer<typeof webhookSubscriptionRequestSchema>;

export const webhookSubscriptionResultSchema = z.object({
  providerSubscriptionId: z.string().min(1).max(500),
});

export type WebhookSubscriptionResult = z.infer<typeof webhookSubscriptionResultSchema>;

/**
 * A connector action is intentionally small and data-only. Callers persist it
 * first; only the worker invokes this interface after the command commits.
 */
export const providerActionRequestSchema = z.object({
  connectionId: z.guid(),
  actionType: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  idempotencyKey: z.string().min(1).max(256),
  input: z.record(z.string(), z.unknown()).default({}),
  settings: z.record(z.string(), z.unknown()).default({}),
  secretReference: z.string().min(1).max(500),
});

export type ProviderActionRequest = z.infer<typeof providerActionRequestSchema>;

export const providerActionResultSchema = z.object({
  providerActionId: z.string().min(1).max(500),
  result: z.record(z.string(), z.unknown()).default({}),
  completedAt: z.iso.datetime(),
});

export type ProviderActionResult = z.infer<typeof providerActionResultSchema>;

export interface Connector {
  readonly manifest: ConnectorManifest;
  /**
   * Verify webhook authenticity. Real adapters resolve the per-connection
   * webhook secret from `secretReference`/`settings` (never a global or
   * fixture secret) and fail closed when it cannot be resolved.
   */
  verifyWebhook(input: {
    headers: Headers;
    rawBody: Uint8Array;
    settings?: Record<string, unknown>;
    secretReference?: string;
  }): Promise<boolean>;
  /**
   * Optional provider subscription handshake (for example Meta's
   * `hub.challenge` GET). Returns the challenge to echo when the presented
   * verify token matches this connection's secret, otherwise null.
   */
  verifyWebhookChallenge?(input: {
    query: Readonly<Record<string, string | undefined>>;
    settings?: Record<string, unknown>;
    secretReference?: string;
  }): Promise<string | null>;
  identifyWebhook(input: { headers: Headers; body: unknown }): {
    deliveryId: string;
    eventType: string;
  };
  normalizeWebhook(input: { headers: Headers; body: unknown }): Promise<WebhookEnvelope>;
  /**
   * Optional multi-event fan-out: a provider delivery carrying several
   * actionable events identifies/normalizes one bounded envelope per event
   * (ingress persists one deduped delivery row per event; the worker
   * selects the envelope matching the claimed row's provider delivery id).
   * An empty list means the verified delivery carried no actionable event.
   * Connectors without these keep the single-event contract above.
   */
  identifyWebhooks?(input: { headers: Headers; body: unknown }): readonly {
    deliveryId: string;
    eventType: string;
  }[];
  normalizeWebhooks?(input: {
    headers: Headers;
    body: unknown;
  }): Promise<readonly WebhookEnvelope[]>;
  validateConnection(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<void>;
  health(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<{ latencyMs: number }>;
  discoverAssets?(input: {
    connectionId: string;
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<readonly ProviderAsset[]>;
  sync?(input: IntegrationSyncRequest): Promise<IntegrationSyncResult>;
  registerWebhook?(input: WebhookSubscriptionRequest): Promise<WebhookSubscriptionResult>;
  unregisterWebhook?(
    input: WebhookSubscriptionRequest & { providerSubscriptionId: string },
  ): Promise<void>;
  /** Explicit allowlist of action types this connector is safe to execute. */
  readonly supportedActionTypes?: readonly string[];
  executeAction?(input: ProviderActionRequest): Promise<ProviderActionResult>;
}

/** Provider adapters that can dispatch a persisted outbound inbox message. */
export interface MessagingConnector extends Connector {
  /** Channels this connector is permitted to normalize into the inbox. */
  readonly messagingChannels?: readonly InboundMessagingWebhook['channel'][];
  sendMessage(input: OutboundMessageRequest): Promise<OutboundMessageResult>;
}

/** Connector registration performs schema validation before a provider adapter can run. */
export class ConnectorRegistry {
  private readonly connectors = new Map<string, Connector>();

  public register(connector: Connector): void {
    const manifest = connectorManifestSchema.parse(connector.manifest);
    if (this.connectors.has(manifest.key))
      throw new Error(`Connector already registered: ${manifest.key}`);
    this.connectors.set(manifest.key, connector);
  }

  public get(key: string): Connector {
    const connector = this.connectors.get(key);
    if (!connector) throw new Error(`Unknown connector: ${key}`);
    return connector;
  }

  public keys(): readonly string[] {
    return [...this.connectors.keys()].sort();
  }
}

/** Development fixture connectors use publicly known secrets and must never run in production. */
export function isDevelopmentConnectorKey(key: string): boolean {
  return key.startsWith('development-');
}

/**
 * Boot-time fail-closed assertion: a production registry must contain zero
 * development fixture connectors. Callers invoke this immediately after
 * building the runtime registry, before serving traffic or processing work.
 */
export function assertConnectorRegistrySafeForEnvironment(
  keys: readonly string[],
  appEnv: string,
): void {
  if (appEnv !== 'production') return;
  const fixtures = keys.filter(isDevelopmentConnectorKey);
  if (fixtures.length > 0) {
    throw new Error(
      `Refusing to boot in production with development connector fixtures registered: ${fixtures.join(', ')}`,
    );
  }
}

export { developmentApiConnector, signDevelopmentApiWebhook } from './development-api.js';
export { developmentEmailConnector, signDevelopmentEmailWebhook } from './development-email.js';
export { developmentMetaEmbeddedSignupConnector } from './development-meta-embedded-signup.js';
export {
  developmentShopifyPublicAppConnector,
  signDevelopmentShopifyWebhook,
} from './development-shopify-public-app.js';
export {
  developmentWooCommerceConnector,
  signDevelopmentWooCommerceWebhook,
} from './development-woocommerce.js';
export {
  developmentWebChatConnector,
  signDevelopmentWebChatWebhook,
} from './development-web-chat.js';
export {
  buildWhatsAppTextRequest,
  developmentWhatsAppCloudApiConnector,
  signDevelopmentWhatsAppCloudApiWebhook,
} from './development-whatsapp-cloud-api.js';
export {
  buildInstagramTextRequest,
  developmentInstagramMessagingConnector,
  signDevelopmentInstagramMessagingWebhook,
} from './development-instagram-messaging.js';
export {
  buildMessengerTextRequest,
  developmentMessengerPlatformConnector,
  signDevelopmentMessengerPlatformWebhook,
} from './development-messenger-platform.js';
export {
  providerBoundaries,
  providerBoundary,
  providerBoundarySchema,
} from './provider-boundaries.js';
export type { ProviderBoundary } from './provider-boundaries.js';

export {
  BackendSecretResolver,
  createEnvSecretResolver,
  EnvSecretBackend,
  isSecretReference,
  parseSecretReference,
  ResolvedSecret,
  secretReferenceFingerprint,
  secretReferenceSchema,
  SecretResolutionError,
} from './secret-resolver.js';
export type {
  SecretBackend,
  SecretReference,
  SecretResolutionErrorCode,
  SecretResolver,
} from './secret-resolver.js';
export {
  createWhatsAppCloudApiConnector,
  whatsappCloudApiManifest,
  WHATSAPP_CLOUD_API_CONNECTOR_KEY,
  WHATSAPP_CLOUD_API_SUPPORTED_ACTION_TYPES,
} from './whatsapp-cloud-api.js';
export type { WhatsAppCloudApiConnectorOptions } from './whatsapp-cloud-api.js';
export {
  createInstagramMessagingConnector,
  instagramMessagingManifest,
  INSTAGRAM_MESSAGING_CONNECTOR_KEY,
  INSTAGRAM_MESSAGING_SUPPORTED_ACTION_TYPES,
} from './instagram-messaging.js';
export type { InstagramMessagingConnectorOptions } from './instagram-messaging.js';
export {
  createMessengerPlatformConnector,
  messengerPlatformManifest,
  MESSENGER_PLATFORM_CONNECTOR_KEY,
  MESSENGER_PLATFORM_SUPPORTED_ACTION_TYPES,
} from './messenger-platform.js';
export type { MessengerPlatformConnectorOptions } from './messenger-platform.js';
export {
  createEmailConnector,
  emailManifest,
  EMAIL_CONNECTOR_KEY,
  EMAIL_SUPPORTED_ACTION_TYPES,
  MAXIMUM_EMAIL_WEBHOOK_FANOUT,
} from './email.js';
export type { EmailConnectorOptions } from './email.js';
export {
  createWebChatConnector,
  issueWebChatSessionToken,
  webChatManifest,
  WEB_CHAT_CONNECTOR_KEY,
  WEB_CHAT_SUPPORTED_ACTION_TYPES,
} from './web-chat.js';
export type { WebChatConnectorOptions } from './web-chat.js';
export {
  createGenericApiConnector,
  genericApiManifest,
  GENERIC_API_CONNECTOR_KEY,
  GENERIC_API_SUPPORTED_ACTION_TYPES,
  MAXIMUM_GENERIC_API_WEBHOOK_FANOUT,
} from './generic-api.js';
export type { GenericApiConnectorOptions } from './generic-api.js';
export {
  createShopifyConnector,
  shopifyManifest,
  SHOPIFY_CONNECTOR_KEY,
  SHOPIFY_SUPPORTED_ACTION_TYPES,
} from './shopify.js';
export type { ShopifyConnectorOptions } from './shopify.js';
export {
  createWooCommerceConnector,
  woocommerceManifest,
  WOOCOMMERCE_CONNECTOR_KEY,
  WOOCOMMERCE_SUPPORTED_ACTION_TYPES,
} from './woocommerce.js';
export type { WooCommerceConnectorOptions } from './woocommerce.js';

export {
  createCarrierConnector,
  carrierManifest,
  CARRIER_CONNECTOR_KEY,
  CARRIER_SUPPORTED_ACTION_TYPES,
} from './carrier.js';
export type { CarrierConnectorOptions } from './carrier.js';
export {
  createPaymentConnector,
  paymentManifest,
  PAYMENT_CONNECTOR_KEY,
  PAYMENT_SUPPORTED_ACTION_TYPES,
} from './payment.js';
export type { PaymentConnectorOptions } from './payment.js';
export { signGenericProviderWebhook } from './generic-provider-common.js';
