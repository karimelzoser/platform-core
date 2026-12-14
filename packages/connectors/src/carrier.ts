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
  genericProviderAddressSchema,
  genericProviderIdempotencyHash,
  maximumGenericProviderActionInputBytes,
  MAXIMUM_GENERIC_PROVIDER_WEBHOOK_FANOUT,
  type GenericProviderOptions,
} from './generic-provider-common.js';

/**
 * Real generic carrier adapter (connector increment 5). Registers only
 * when `ENABLE_CARRIER_CONNECTOR=true`; otherwise production has no
 * carrier route (fail closed, never a fixture fallback).
 *
 * Transport is a generic HTTPS carrier API shape — no vendor hard-coded:
 *
 * ```text
 * POST {base}/v1/rates                          -> { quotes: [...] }
 * POST {base}/v1/shipments                      -> { id, tracking_number,
 *                                                    tracking_url?, label_url? }
 * POST {base}/v1/shipments/{id}/pickup|cancel|reschedule|address
 * GET  {base}/v1/account                        -> { id?, name? }
 * ```
 *
 * `providerBaseUrl` is operator-controlled
 * (`CARRIER_PROVIDER_API_BASE_URL`), never a tenant setting. Settings:
 * `accountLabel`, `defaultServiceCode`, `origin` (ship-from address),
 * optional `webhookTimestampToleranceSeconds`. Bundle
 * `{apiKey, webhookSecret}` behind a `secret://` reference only.
 *
 * Typed actions run through the committed provider-action ledger; the
 * shipment action names match the shipping domain's queued operations
 * (`shipping.shipment.create_label` etc.) so a carrier account bound to
 * this connection executes them directly. Label results carry
 * `externalShipmentId`/`trackingNumber`/`trackingUrl`, which the worker
 * already applies to the canonical shipment. Tracking webhooks are
 * signed (`x-platform-carrier-signature: t=,v1=` HMAC, see
 * generic-provider-common), single event or bounded `{events: [...]}`
 * batch, normalized to canonical `shipping.tracking_event` payloads —
 * raw carrier JSON never becomes canonical state.
 *
 * Honest limits: synthetic contract tests only; staging certification
 * with a real carrier account is still owed. Label document retrieval
 * beyond the returned `label_url`, customs paperwork and rate shopping
 * across carriers are not implemented.
 */

export const CARRIER_CONNECTOR_KEY = 'generic-carrier';

export const CARRIER_SUPPORTED_ACTION_TYPES = [
  'shipping.rate.quote',
  'shipping.shipment.create_label',
  'shipping.shipment.request_pickup',
  'shipping.shipment.cancel_shipment',
  'shipping.shipment.reschedule_delivery',
  'shipping.shipment.update_delivery_address',
] as const;

export const carrierManifest: ConnectorManifest = {
  key: CARRIER_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'SHIPPING',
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
      defaultServiceCode: { type: 'string' },
      origin: { type: 'object' },
      webhookTimestampToleranceSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
    },
    additionalProperties: false,
  },
};

export type CarrierConnectorOptions = GenericProviderOptions;

const settingsSchema = z
  .object({
    accountLabel: z.string().trim().min(1).max(300).optional(),
    defaultServiceCode: z.string().trim().min(1).max(200).optional(),
    origin: genericProviderAddressSchema.optional(),
    webhookTimestampToleranceSeconds: z.number().int().min(60).max(3_600).optional(),
  })
  .strict();

type CarrierSettings = z.infer<typeof settingsSchema>;

const packageSchema = z
  .object({
    weightGrams: z.number().int().min(1).max(100_000_000),
    lengthMm: z.number().int().min(1).max(100_000).optional(),
    widthMm: z.number().int().min(1).max(100_000).optional(),
    heightMm: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

const rateQuoteInputSchema = z
  .object({
    canonicalShipmentId: z.guid().optional(),
    origin: genericProviderAddressSchema.optional(),
    destination: genericProviderAddressSchema,
    packages: z.array(packageSchema).min(1).max(50),
    serviceCode: z.string().trim().min(1).max(200).optional(),
    declaredValueMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
  })
  .strict();

const createLabelInputSchema = z
  .object({
    canonicalShipmentId: z.guid(),
    canonicalOrderId: z.guid().optional(),
    fulfillmentId: z.guid().optional(),
    trackingNumber: z.string().trim().min(1).max(300).nullable().optional(),
    origin: genericProviderAddressSchema.optional(),
    destination: genericProviderAddressSchema.optional(),
    packages: z.array(packageSchema).min(1).max(50).optional(),
    serviceCode: z.string().trim().min(1).max(200).optional(),
    declaredValueMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    reference: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const shipmentOperationInputSchema = z
  .object({
    canonicalShipmentId: z.guid(),
    canonicalOrderId: z.guid().optional(),
    fulfillmentId: z.guid().optional(),
    externalShipmentId: z.string().trim().min(1).max(500).optional(),
    trackingNumber: z.string().trim().min(1).max(300).nullable().optional(),
    reason: z.string().trim().min(1).max(4_000).optional(),
    scheduledAt: z.iso.datetime().optional(),
    destination: genericProviderAddressSchema.optional(),
    // Enrichment fields the shipping domain queues with every operation.
    serviceCode: z.string().trim().min(1).max(200).optional(),
    packages: z.array(packageSchema).min(1).max(50).optional(),
    declaredValueMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
  })
  .strict();

const quoteResponseSchema = z.object({
  quotes: z
    .array(
      z.object({
        service_code: z.string().min(1).max(200),
        service_name: z.string().min(1).max(300).optional(),
        amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        currency: z.string().regex(/^[A-Z]{3}$/u),
        estimated_delivery_at: z.iso.datetime().optional(),
        transit_days: z.number().int().min(0).max(365).optional(),
      }),
    )
    .max(50),
});

const labelResponseSchema = z.object({
  id: z.string().min(1).max(500),
  tracking_number: z.string().min(1).max(300),
  tracking_url: z.url().max(2_000).optional(),
  label_url: z.url().max(2_000).optional(),
  service_code: z.string().min(1).max(200).optional(),
  amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/u)
    .optional(),
});

const operationResponseSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  status: z.string().min(1).max(100).optional(),
});

const trackingStatusSchema = z.enum([
  'LABEL_CREATED',
  'HANDED_OVER',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'RETURN_TO_SENDER',
  'RETURNED',
  'CANCELLED',
]);

const trackingEventSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  event: z.literal('shipment.tracking_updated'),
  shipment_id: z.string().min(1).max(500).optional(),
  tracking_number: z.string().min(1).max(300),
  status: trackingStatusSchema,
  raw_code: z.string().min(1).max(300).optional(),
  description: z.string().min(1).max(4_000).optional(),
  location_name: z.string().min(1).max(500).optional(),
  country_code: z
    .string()
    .regex(/^[A-Z]{2}$/u)
    .optional(),
  occurred_at: z.iso.datetime().optional(),
});

const webhookBodySchema = z.union([
  trackingEventSchema,
  z.object({ events: z.array(trackingEventSchema).min(1).max(200) }),
]);

const signatureHeader = 'x-platform-carrier-signature';

function addressPayload(address: z.infer<typeof genericProviderAddressSchema>) {
  return {
    name: address.name,
    ...(address.company ? { company: address.company } : {}),
    line1: address.line1,
    ...(address.line2 ? { line2: address.line2 } : {}),
    city: address.city,
    ...(address.region ? { region: address.region } : {}),
    ...(address.postalCode ? { postal_code: address.postalCode } : {}),
    country_code: address.countryCode,
    ...(address.phone ? { phone: address.phone } : {}),
    ...(address.email ? { email: address.email } : {}),
  };
}

export function createCarrierConnector(options: CarrierConnectorOptions): Connector {
  const runtime = createGenericProviderRuntime(options, 'Carrier');

  function parseSettings(settings: Record<string, unknown>): CarrierSettings {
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
            event.shipment_id ?? '',
            event.tracking_number,
            event.status,
            event.occurred_at ?? '',
            event.raw_code ?? '',
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      const deliveryId = `carrier:tracking:${event.id ?? hash}`;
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
          resource: { type: 'carrier_shipment', providerId: event.tracking_number },
          payload: {
            kind: 'shipping.tracking_event',
            provider: 'generic-carrier',
            ...(event.shipment_id ? { externalShipmentId: event.shipment_id } : {}),
            trackingNumber: event.tracking_number,
            status: event.status,
            ...(event.raw_code ? { rawCode: event.raw_code } : {}),
            ...(event.description ? { description: event.description } : {}),
            ...(event.location_name ? { locationName: event.location_name } : {}),
            ...(event.country_code ? { countryCode: event.country_code } : {}),
            ...(event.occurred_at ? { occurredAt: event.occurred_at } : {}),
            dedupeKey: `generic-carrier:tracking:${hash}`,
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
    const settings = parseSettings(input.settings);
    const bundle = await runtime.resolveBundle(input.secretReference);
    const idempotencyKey = genericProviderIdempotencyHash(input.idempotencyKey);
    const completedAt = (): string => runtime.now().toISOString();

    if (input.actionType === 'shipping.rate.quote') {
      const parsed = rateQuoteInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const origin = parsed.data.origin ?? settings.origin;
      if (!origin) throw new ConnectorError('INVALID_REQUEST', false);
      const decoded = await runtime.request({
        bundle,
        method: 'POST',
        path: '/v1/rates',
        idempotencyKey,
        body: {
          origin: addressPayload(origin),
          destination: addressPayload(parsed.data.destination),
          packages: parsed.data.packages.map((pkg) => ({
            weight_grams: pkg.weightGrams,
            ...(pkg.lengthMm ? { length_mm: pkg.lengthMm } : {}),
            ...(pkg.widthMm ? { width_mm: pkg.widthMm } : {}),
            ...(pkg.heightMm ? { height_mm: pkg.heightMm } : {}),
          })),
          ...((parsed.data.serviceCode ?? settings.defaultServiceCode)
            ? { service_code: parsed.data.serviceCode ?? settings.defaultServiceCode }
            : {}),
          ...(parsed.data.declaredValueMinor !== undefined
            ? { declared_value_minor: parsed.data.declaredValueMinor }
            : {}),
          ...(parsed.data.currency ? { currency: parsed.data.currency } : {}),
        },
      });
      const quotes = quoteResponseSchema.safeParse(decoded);
      if (!quotes.success) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
      return {
        providerActionId: `rate-quote:${idempotencyKey.slice(0, 32)}`,
        result: {
          actionType: input.actionType,
          quotes: quotes.data.quotes.map((quote) => ({
            serviceCode: quote.service_code,
            ...(quote.service_name ? { serviceName: quote.service_name } : {}),
            amountMinor: quote.amount_minor,
            currency: quote.currency,
            ...(quote.estimated_delivery_at
              ? { estimatedDeliveryAt: quote.estimated_delivery_at }
              : {}),
            ...(quote.transit_days !== undefined ? { transitDays: quote.transit_days } : {}),
          })),
        },
        completedAt: completedAt(),
      };
    }

    if (input.actionType === 'shipping.shipment.create_label') {
      const parsed = createLabelInputSchema.safeParse(input.input);
      if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
      const origin = parsed.data.origin ?? settings.origin;
      const decoded = await runtime.request({
        bundle,
        method: 'POST',
        path: '/v1/shipments',
        idempotencyKey,
        body: {
          reference: parsed.data.reference ?? parsed.data.canonicalShipmentId,
          ...(origin ? { origin: addressPayload(origin) } : {}),
          ...(parsed.data.destination
            ? { destination: addressPayload(parsed.data.destination) }
            : {}),
          ...(parsed.data.packages
            ? {
                packages: parsed.data.packages.map((pkg) => ({
                  weight_grams: pkg.weightGrams,
                  ...(pkg.lengthMm ? { length_mm: pkg.lengthMm } : {}),
                  ...(pkg.widthMm ? { width_mm: pkg.widthMm } : {}),
                  ...(pkg.heightMm ? { height_mm: pkg.heightMm } : {}),
                })),
              }
            : {}),
          ...((parsed.data.serviceCode ?? settings.defaultServiceCode)
            ? { service_code: parsed.data.serviceCode ?? settings.defaultServiceCode }
            : {}),
          ...(parsed.data.declaredValueMinor !== undefined
            ? { declared_value_minor: parsed.data.declaredValueMinor }
            : {}),
          ...(parsed.data.currency ? { currency: parsed.data.currency } : {}),
        },
      });
      const label = labelResponseSchema.safeParse(decoded);
      if (!label.success) throw new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
      return {
        providerActionId: label.data.id,
        result: {
          actionType: input.actionType,
          externalShipmentId: label.data.id,
          trackingNumber: label.data.tracking_number,
          ...(label.data.tracking_url ? { trackingUrl: label.data.tracking_url } : {}),
          ...(label.data.label_url ? { labelUrl: label.data.label_url } : {}),
          ...(label.data.service_code ? { serviceCode: label.data.service_code } : {}),
          ...(label.data.amount_minor !== undefined
            ? { amountMinor: label.data.amount_minor }
            : {}),
          ...(label.data.currency ? { currency: label.data.currency } : {}),
        },
        completedAt: completedAt(),
      };
    }

    const operationPaths: Record<string, string> = {
      'shipping.shipment.request_pickup': 'pickup',
      'shipping.shipment.cancel_shipment': 'cancel',
      'shipping.shipment.reschedule_delivery': 'reschedule',
      'shipping.shipment.update_delivery_address': 'address',
    };
    const operation = operationPaths[input.actionType];
    if (!operation) throw new ConnectorError('UNSUPPORTED_OPERATION', false);
    const parsed = shipmentOperationInputSchema.safeParse(input.input);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    if (input.actionType === 'shipping.shipment.reschedule_delivery' && !parsed.data.scheduledAt) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    if (
      input.actionType === 'shipping.shipment.update_delivery_address' &&
      !parsed.data.destination
    ) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    const externalId =
      parsed.data.externalShipmentId ??
      parsed.data.trackingNumber ??
      parsed.data.canonicalShipmentId;
    const decoded = await runtime.request({
      bundle,
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(externalId)}/${operation}`,
      idempotencyKey,
      body: {
        reference: parsed.data.canonicalShipmentId,
        ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        ...(parsed.data.scheduledAt ? { scheduled_at: parsed.data.scheduledAt } : {}),
        ...(parsed.data.destination
          ? { destination: addressPayload(parsed.data.destination) }
          : {}),
      },
    });
    const result = operationResponseSchema.safeParse(decoded ?? {});
    return {
      providerActionId: (result.success ? result.data.id : undefined) ?? externalId,
      result: {
        actionType: input.actionType,
        externalShipmentId: externalId,
        ...(result.success && result.data.status ? { status: result.data.status } : {}),
      },
      completedAt: completedAt(),
    };
  }

  return {
    manifest: carrierManifest,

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
          assetType: 'carrier_account',
          providerId: account.id ?? parsed.accountLabel ?? 'default',
          ...((account.name ?? parsed.accountLabel)
            ? { name: account.name ?? parsed.accountLabel }
            : {}),
          state: 'ACTIVE',
          attributes: {
            ...(parsed.defaultServiceCode ? { defaultServiceCode: parsed.defaultServiceCode } : {}),
          },
        },
      ];
    },

    supportedActionTypes: CARRIER_SUPPORTED_ACTION_TYPES,
    executeAction,
  };
}
