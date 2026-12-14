import { createHash } from 'node:crypto';
import type { ConnectorManifest } from '@platform/contracts';
import { z } from 'zod';
import type {
  Connector,
  ProviderActionRequest,
  ProviderActionResult,
  ProviderAsset,
  WebhookEnvelope,
} from './index.js';
import { ConnectorError, webhookEnvelopeSchema } from './index.js';
import {
  createGenericProviderRuntime,
  genericProviderIdempotencyHash,
  maximumGenericProviderActionInputBytes,
  MAXIMUM_GENERIC_PROVIDER_WEBHOOK_FANOUT,
  type GenericProviderOptions,
} from './generic-provider-common.js';

/**
 * Real generic payment adapter (connector increment 5). Registers only
 * when `ENABLE_PAYMENT_CONNECTOR=true`; otherwise production has no
 * payment route (fail closed, never a fixture fallback).
 *
 * PCI boundary (hard rule): this adapter is hosted-checkout only. It
 * creates provider-hosted payment links/sessions and issues refunds
 * against provider payment ids. Card data (PAN, CVV, expiry, track
 * data) must never reach this platform: action inputs are strict
 * schemas, any card-shaped key anywhere in the input is rejected
 * before a provider call, and no field in settings, results or
 * webhooks carries card data. The customer enters payment details on
 * the provider's hosted page only, keeping the platform out of PCI DSS
 * cardholder-data scope for this flow (SAQ A-style hosted redirect;
 * the merchant's own PCI obligations still apply).
 *
 * Transport is a generic HTTPS payment-provider shape — no vendor
 * hard-coded:
 *
 * ```text
 * POST {base}/v1/checkout/sessions   -> { id, url, expires_at? }
 * POST {base}/v1/refunds             -> { id, status }
 * GET  {base}/v1/account             -> { id?, name? }
 * ```
 *
 * `providerBaseUrl` is operator-controlled
 * (`PAYMENT_PROVIDER_API_BASE_URL`), never a tenant setting. Settings:
 * `accountLabel`, `defaultCurrency`, `successUrl`/`cancelUrl` (HTTPS),
 * optional `webhookTimestampToleranceSeconds`. Bundle
 * `{apiKey, webhookSecret}` behind a `secret://` reference only.
 * Every mutating call carries a hashed idempotency key derived from
 * the committed provider-action ledger key, so ledger retries replay
 * safely at the provider.
 *
 * Signed webhooks (`x-platform-payment-signature: t=,v1=` HMAC, see
 * generic-provider-common), single event or bounded `{events: [...]}`
 * batch, normalize to canonical `payment.status_event` payloads.
 *
 * Honest limits: synthetic contract tests only; staging certification
 * with a real provider account (including webhook endpoint
 * registration and refund policy) is still owed. Subscriptions,
 * payouts, disputes/chargebacks and payment-method vaulting are not
 * implemented.
 */

export const PAYMENT_CONNECTOR_KEY = 'generic-payment';

export const PAYMENT_SUPPORTED_ACTION_TYPES = [
  'payment.checkout.create',
  'payment.refund.issue',
] as const;

export const paymentManifest: ConnectorManifest = {
  key: PAYMENT_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'PAYMENT',
  capabilities: ['webhooks', 'provider.assets', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {apiKey, webhookSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    properties: {
      accountLabel: { type: 'string' },
      defaultCurrency: { type: 'string', pattern: '^[A-Z]{3}$' },
      successUrl: { type: 'string', format: 'uri' },
      cancelUrl: { type: 'string', format: 'uri' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
    },
    additionalProperties: false,
  },
};

export type PaymentConnectorOptions = GenericProviderOptions;

const httpsUrlSchema = z
  .url()
  .max(2_000)
  .refine((value) => new URL(value).protocol === 'https:', {
    message: 'URL must be HTTPS',
  });

const settingsSchema = z
  .object({
    accountLabel: z.string().trim().min(1).max(300).optional(),
    defaultCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    successUrl: httpsUrlSchema.optional(),
    cancelUrl: httpsUrlSchema.optional(),
    webhookTimestampToleranceSeconds: z.number().int().min(60).max(3_600).optional(),
  })
  .strict();

type PaymentSettings = z.infer<typeof settingsSchema>;

const checkoutInputSchema = z
  .object({
    canonicalOrderId: z.guid().optional(),
    canonicalPaymentId: z.guid().optional(),
    amountMinor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    description: z.string().trim().min(1).max(500).optional(),
    customerEmail: z.email().max(500).optional(),
    reference: z.string().trim().min(1).max(200).optional(),
    successUrl: httpsUrlSchema.optional(),
    cancelUrl: httpsUrlSchema.optional(),
    expiresAt: z.iso.datetime().optional(),
    lineItems: z
      .array(
        z
          .object({
            title: z.string().trim().min(1).max(500),
            quantity: z.number().int().min(1).max(1_000_000),
            unitAmountMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
          })
          .strict(),
      )
      .min(1)
      .max(100)
      .optional(),
  })
  .strict();

const refundInputSchema = z
  .object({
    canonicalOrderId: z.guid().optional(),
    canonicalPaymentId: z.guid().optional(),
    externalPaymentId: z.string().trim().min(1).max(500),
    amountMinor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const checkoutResponseSchema = z.object({
  id: z.string().min(1).max(500),
  url: httpsUrlSchema,
  expires_at: z.iso.datetime().optional(),
  status: z.string().min(1).max(100).optional(),
});

const refundResponseSchema = z.object({
  id: z.string().min(1).max(500),
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']).optional(),
  amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/u)
    .optional(),
});

const paymentStatusSchema = z.enum([
  'PENDING',
  'AUTHORIZED',
  'CAPTURED',
  'FAILED',
  'VOIDED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

const statusEventSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  event: z.literal('payment.status_updated'),
  payment_id: z.string().min(1).max(500),
  status: paymentStatusSchema,
  amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/u)
    .optional(),
  reference: z.string().min(1).max(200).optional(),
  occurred_at: z.iso.datetime().optional(),
});

const webhookBodySchema = z.union([
  statusEventSchema,
  z.object({ events: z.array(statusEventSchema).min(1).max(200) }),
]);

const signatureHeader = 'x-platform-payment-signature';

/**
 * Cardholder-data tripwire: any card-shaped key at any depth rejects
 * the action before a provider call (PCI boundary, see header). Strict
 * input schemas already reject unknown keys; this catches card data
 * smuggled inside otherwise-valid free-form values.
 */
const cardKeyPattern =
  /^(card|card_number|cardnumber|pan|cvv|cvc|card_cvv|card_cvc|expiry|exp_month|exp_year|card_expiry|track1|track2|pin)$/iu;

export function containsCardDataKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => containsCardDataKey(entry, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(
    ([key, entry]) => cardKeyPattern.test(key) || containsCardDataKey(entry, depth + 1),
  );
}

export function createPaymentConnector(options: PaymentConnectorOptions): Connector {
  const runtime = createGenericProviderRuntime(options, 'Payment');

  function parseSettings(settings: Record<string, unknown>): PaymentSettings {
    const parsed = settingsSchema.safeParse(settings);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    return parsed.data;
  }

  function normalizeWebhooks(body: unknown): WebhookEnvelope[] {
    const parsed = webhookBodySchema.safeParse(body);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    const events = 'events' in parsed.data ? parsed.data.events : [parsed.data];
    const envelopes: WebhookEnvelope[] = [];
    const seen = new Set<string>();
    for (const event of events) {
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            event.payment_id,
            event.status,
            event.amount_minor ?? '',
            event.occurred_at ?? '',
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      const deliveryId = `payment:status:${event.id ?? hash}`;
      if (seen.has(deliveryId)) continue;
      seen.add(deliveryId);
      if (envelopes.length >= MAXIMUM_GENERIC_PROVIDER_WEBHOOK_FANOUT) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      envelopes.push(
        webhookEnvelopeSchema.parse({
          deliveryId,
          eventType: event.event,
          occurredAt: event.occurred_at,
          resource: { type: 'payment', providerId: event.payment_id },
          payload: {
            kind: 'payment.status_event',
            provider: 'generic-payment',
            externalPaymentId: event.payment_id,
            status: event.status,
            ...(event.amount_minor !== undefined ? { amountMinor: event.amount_minor } : {}),
            ...(event.currency ? { currency: event.currency } : {}),
            ...(event.reference ? { reference: event.reference } : {}),
            ...(event.occurred_at ? { occurredAt: event.occurred_at } : {}),
            dedupeKey: `generic-payment:status:${hash}`,
          },
        }),
      );
    }
    return envelopes;
  }

  function firstEnvelope(body: unknown): WebhookEnvelope {
    const envelope = normalizeWebhooks(body)[0];
    if (!envelope) throw new ConnectorError('INVALID_REQUEST', false);
    return envelope;
  }

  async function executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
    if (JSON.stringify(input.input).length > maximumGenericProviderActionInputBytes) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    if (containsCardDataKey(input.input)) {
      // Hosted checkout only: card data must never reach this platform.
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    const settings = parseSettings(input.settings);
    const bundle = await runtime.resolveBundle(input.secretReference);
    const idempotencyKey = genericProviderIdempotencyHash(input.idempotencyKey);
    const completedAt = (): string => runtime.now().toISOString();

    if (input.actionType === 'payment.checkout.create') {
      const parsed = checkoutInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const currency = parsed.data.currency ?? settings.defaultCurrency;
      if (!currency) throw new ConnectorError('INVALID_REQUEST', false);
      const successUrl = parsed.data.successUrl ?? settings.successUrl;
      const cancelUrl = parsed.data.cancelUrl ?? settings.cancelUrl;
      const decoded = await runtime.request({
        bundle,
        method: 'POST',
        path: '/v1/checkout/sessions',
        idempotencyKey,
        body: {
          amount_minor: parsed.data.amountMinor,
          currency,
          ...(parsed.data.description ? { description: parsed.data.description } : {}),
          ...(parsed.data.customerEmail ? { customer_email: parsed.data.customerEmail } : {}),
          reference:
            parsed.data.reference ?? parsed.data.canonicalPaymentId ?? parsed.data.canonicalOrderId,
          ...(successUrl ? { success_url: successUrl } : {}),
          ...(cancelUrl ? { cancel_url: cancelUrl } : {}),
          ...(parsed.data.expiresAt ? { expires_at: parsed.data.expiresAt } : {}),
          ...(parsed.data.lineItems
            ? {
                line_items: parsed.data.lineItems.map((item) => ({
                  title: item.title,
                  quantity: item.quantity,
                  unit_amount_minor: item.unitAmountMinor,
                })),
              }
            : {}),
        },
      });
      const session = checkoutResponseSchema.safeParse(decoded);
      if (!session.success) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
      return {
        providerActionId: session.data.id,
        result: {
          actionType: input.actionType,
          externalPaymentId: session.data.id,
          checkoutUrl: session.data.url,
          amountMinor: parsed.data.amountMinor,
          currency,
          ...(session.data.expires_at ? { expiresAt: session.data.expires_at } : {}),
          ...(session.data.status ? { status: session.data.status } : {}),
        },
        completedAt: completedAt(),
      };
    }

    if (input.actionType === 'payment.refund.issue') {
      const parsed = refundInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const decoded = await runtime.request({
        bundle,
        method: 'POST',
        path: '/v1/refunds',
        idempotencyKey,
        body: {
          payment_id: parsed.data.externalPaymentId,
          ...(parsed.data.amountMinor !== undefined
            ? { amount_minor: parsed.data.amountMinor }
            : {}),
          ...((parsed.data.currency ?? settings.defaultCurrency)
            ? { currency: parsed.data.currency ?? settings.defaultCurrency }
            : {}),
          ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        },
      });
      const refund = refundResponseSchema.safeParse(decoded);
      if (!refund.success) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
      return {
        providerActionId: refund.data.id,
        result: {
          actionType: input.actionType,
          externalRefundId: refund.data.id,
          externalPaymentId: parsed.data.externalPaymentId,
          ...(refund.data.status ? { status: refund.data.status } : {}),
          ...(refund.data.amount_minor !== undefined
            ? { amountMinor: refund.data.amount_minor }
            : {}),
          ...(refund.data.currency ? { currency: refund.data.currency } : {}),
        },
        completedAt: completedAt(),
      };
    }

    throw new ConnectorError('UNSUPPORTED_OPERATION', false);
  }

  return {
    manifest: paymentManifest,

    verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const tolerance =
        settingsSchema.partial().safeParse(settings ?? {}).data?.webhookTimestampToleranceSeconds ??
        300;
      return runtime.verifySignedWebhook({
        headerValue: headers.get(signatureHeader),
        rawBody,
        secretReference,
        toleranceSeconds: tolerance,
      });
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
      parseSettings(settings);
      await runtime.fetchAccount({ secretReference });
    },

    async health({ settings, secretReference }): Promise<{ latencyMs: number }> {
      parseSettings(settings);
      const started = Date.now();
      await runtime.fetchAccount({ secretReference });
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets({ settings, secretReference }): Promise<readonly ProviderAsset[]> {
      const parsed = parseSettings(settings);
      const account = await runtime.fetchAccount({ secretReference });
      return [
        {
          assetType: 'payment_account',
          providerId: account.id ?? parsed.accountLabel ?? 'default',
          ...((account.name ?? parsed.accountLabel)
            ? { name: account.name ?? parsed.accountLabel }
            : {}),
          state: 'ACTIVE',
          attributes: {
            ...(parsed.defaultCurrency ? { defaultCurrency: parsed.defaultCurrency } : {}),
          },
        },
      ];
    },

    supportedActionTypes: PAYMENT_SUPPORTED_ACTION_TYPES,
    executeAction,
  };
}
