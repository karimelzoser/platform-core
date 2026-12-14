import type { ConnectorManifest } from '@platform/contracts';
import { z } from 'zod';
import {
  COMMERCE_SUPPORTED_ACTION_TYPES,
  commerceCommandDedupeKey,
  commerceRequest,
  commerceSyncPageSize,
  externalIdText,
  fulfillmentActionInputSchema,
  isPrivateLiteralHost,
  isoDateTime,
  maximumCommerceActionInputBytes,
  minorToMoney,
  moneyToMinor,
  optionalText,
  orderActionInputSchema,
  parseActionInput,
  parseCommerceCommand,
  refundActionInputSchema,
  resolveCredentialBundle,
  verifyBase64Hmac,
} from './commerce-common.js';
import type {
  CommerceSyncCommand,
  Connector,
  IntegrationSyncRequest,
  IntegrationSyncResult,
  ProviderActionRequest,
  ProviderActionResult,
  ProviderAsset,
  WebhookEnvelope,
} from './index.js';
import { ConnectorError, webhookEnvelopeSchema } from './index.js';
import type { SecretResolver } from './secret-resolver.js';

/**
 * Real WooCommerce adapter (workstream 7, fourth increment), separate from
 * the `development-woocommerce` fixture. Registers only when
 * `ENABLE_WOOCOMMERCE_CONNECTOR=true`; otherwise production has no
 * WooCommerce route (fail closed, never a fixture fallback).
 *
 * - Settings: `storeUrl` (tenant-chosen, so SSRF-constrained: public HTTPS
 *   only, no credentials, no private/loopback/link-local literal hosts, no
 *   query/fragment; a WordPress subdirectory path prefix is allowed.
 *   Residual risk, documented honestly: DNS rebinding to a private
 *   address is not resolved here and needs egress policy at deploy time),
 *   optional `defaultCurrency`.
 * - Bundle `{consumerKey, consumerSecret, webhookSecret}` behind a
 *   `secret://` reference only. REST auth is HTTP Basic over HTTPS;
 *   query-string credential auth is deliberately unsupported (secrets
 *   never ride in URLs). `webhookSecret` is the per-webhook secret
 *   WooCommerce signs deliveries with.
 * - Webhooks: `X-WC-Webhook-Signature` base64 HMAC-SHA256 of the raw
 *   body; `X-WC-Webhook-Source` must match the store origin when settings
 *   are known; order/product/customer topics normalize to canonical
 *   `commerce.sync_command`s. WooCommerce's unsigned `webhook_id` ping is
 *   rejected (fail closed).
 * - Sync: one bounded page per run across products -> orders -> customers
 *   (`wp-json/wc/v3`, page/per_page + X-WP-TotalPages), emitting canonical
 *   commands. Incremental runs filter `modified_after` from the cursor.
 * - Actions through the committed provider-action ledger:
 *   confirm (status -> processing)/modify (bounded patch)/cancel
 *   (status -> cancelled), fulfillment/tracking (WooCommerce core has no
 *   shipment entity, so tracking is written as order meta
 *   `_platform_tracking_*` and create also completes the order), refund
 *   issue (`api_refund: true`).
 *
 * Honest limits: contract tests use synthetic recorded-shape fixtures;
 * staging certification against a real WooCommerce store is still owed
 * and enabling the flag is not a production claim. OAuth/REST-key
 * provisioning, webhook subscription management and Shipment Tracking
 * extension integration are not implemented.
 */

export const WOOCOMMERCE_CONNECTOR_KEY = 'woocommerce';
export const WOOCOMMERCE_SUPPORTED_ACTION_TYPES = COMMERCE_SUPPORTED_ACTION_TYPES;

export const woocommerceManifest: ConnectorManifest = {
  key: WOOCOMMERCE_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'COMMERCE',
  capabilities: ['webhooks', 'sync', 'provider.assets', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {consumerKey, consumerSecret, webhookSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['storeUrl'],
    properties: {
      storeUrl: { type: 'string', format: 'uri' },
      defaultCurrency: { type: 'string', pattern: '^[A-Z]{3}$' },
      storeId: { type: 'string', format: 'uuid' },
    },
    additionalProperties: false,
  },
};

export interface WooCommerceConnectorOptions {
  secretResolver: SecretResolver;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => Date;
}

const settingsSchema = z
  .object({
    storeUrl: z
      .url()
      .max(2_000)
      .refine(
        (value) => {
          const url = new URL(value);
          return (
            url.protocol === 'https:' &&
            url.username === '' &&
            url.password === '' &&
            url.search === '' &&
            url.hash === '' &&
            !isPrivateLiteralHost(url.hostname)
          );
        },
        { message: 'Store URL must be public HTTPS without credentials' },
      ),
    defaultCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    // Optional canonical store binding: when set, the commerce sync
    // applier applies this connection's commands to that store (tenant
    // verified at apply time); otherwise it binds/creates one store
    // per connection via commerce.provider_mappings.
    storeId: z.guid().optional(),
  })
  .strict();
type WooSettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({
    consumerKey: z.string().min(1).max(4_096),
    consumerSecret: z.string().min(1).max(4_096),
    webhookSecret: z.string().min(1).max(4_096),
  })
  .strict();
type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const recordSchema = z.record(z.string(), z.unknown());
const syncCursorSchema = z
  .object({
    resource: z.enum(['products', 'orders', 'customers']).default('products'),
    page: z.number().int().min(1).max(100_000).default(1),
    updatedSince: z.iso.datetime().optional(),
    syncStartedAt: z.iso.datetime().optional(),
  })
  .strict();

const actionableTopics = new Set([
  'order.created',
  'order.updated',
  'product.created',
  'product.updated',
  'customer.created',
  'customer.updated',
]);

function asRecord(value: unknown): Record<string, unknown> {
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
  return parsed.data;
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).map(asRecord);
}

function productCommand(
  body: Record<string, unknown>,
  currency: string | undefined,
): CommerceSyncCommand {
  const externalId = externalIdText(body['id']);
  const data = {
    title: optionalText(body['name'], 500) ?? 'Untitled product',
    ...(asArray(body['categories'])[0]?.['name']
      ? { productType: optionalText(asArray(body['categories'])[0]?.['name'], 300) }
      : {}),
    status:
      body['status'] === 'publish' ? 'ACTIVE' : body['status'] === 'trash' ? 'ARCHIVED' : 'DRAFT',
    variants: [
      {
        externalId,
        title: optionalText(body['name'], 500) ?? 'Default',
        ...(optionalText(body['sku'], 300) ? { sku: optionalText(body['sku'], 300) } : {}),
        priceMinor: moneyToMinor(
          body['price'] === '' || body['price'] == null ? '0' : body['price'],
        ),
        ...(currency ? { currency } : {}),
        ...(typeof body['stock_quantity'] === 'number'
          ? { inventoryQuantity: Math.trunc(body['stock_quantity']) }
          : {}),
      },
    ],
  } as const;
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'woocommerce',
    command: 'product.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('woocommerce', 'product.upsert', externalId, data),
    ...(isoDateTime(body['date_modified_gmt'])
      ? { updatedAt: isoDateTime(`${String(body['date_modified_gmt'])}Z`) }
      : {}),
    data,
  });
}

function orderCommand(body: Record<string, unknown>): CommerceSyncCommand {
  const externalId = externalIdText(body['id']);
  const status = optionalText(body['status'], 100) ?? 'pending';
  const lines = asArray(body['line_items']).map((line) => ({
    ...(line['id'] !== undefined ? { externalId: externalIdText(line['id']) } : {}),
    ...(line['product_id'] ? { productExternalId: externalIdText(line['product_id']) } : {}),
    ...(line['variation_id'] ? { variantExternalId: externalIdText(line['variation_id']) } : {}),
    ...(optionalText(line['sku'], 300) ? { sku: optionalText(line['sku'], 300) } : {}),
    title: optionalText(line['name'], 500) ?? 'Item',
    quantity: Math.max(1, Math.trunc(Number(line['quantity'] ?? 1)) || 1),
    unitPriceMinor: moneyToMinor(line['price'] ?? '0'),
    discountMinor: Math.max(
      0,
      moneyToMinor(line['subtotal'] ?? '0') - moneyToMinor(line['total'] ?? '0'),
    ),
    taxMinor: moneyToMinor(line['total_tax'] ?? '0'),
  }));
  const data = {
    orderNumber: optionalText(body['number'], 200) ?? externalId,
    currency: optionalText(body['currency'], 3)?.toUpperCase() ?? '',
    status:
      status === 'cancelled' || status === 'failed' || status === 'trash'
        ? 'CANCELLED'
        : status === 'completed'
          ? 'CLOSED'
          : status === 'pending' || status === 'on-hold' || status === 'checkout-draft'
            ? 'PENDING'
            : 'CONFIRMED',
    financialStatus:
      status === 'refunded'
        ? 'REFUNDED'
        : body['date_paid_gmt']
          ? 'PAID'
          : status === 'processing' || status === 'completed'
            ? 'PAID'
            : 'PENDING',
    fulfillmentStatus:
      status === 'cancelled' || status === 'failed'
        ? 'CANCELLED'
        : status === 'completed'
          ? 'FULFILLED'
          : 'UNFULFILLED',
    totalMinor: moneyToMinor(body['total'] ?? '0'),
    shippingMinor: moneyToMinor(body['shipping_total'] ?? '0'),
    discountMinor: moneyToMinor(body['discount_total'] ?? '0'),
    taxMinor: moneyToMinor(body['total_tax'] ?? '0'),
    ...(isoDateTime(body['date_created_gmt'])
      ? { placedAt: isoDateTime(`${String(body['date_created_gmt'])}Z`) }
      : {}),
    ...(body['customer_id'] ? { customerExternalId: externalIdText(body['customer_id']) } : {}),
    lines,
  } as const;
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'woocommerce',
    command: 'order.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('woocommerce', 'order.upsert', externalId, data),
    ...(isoDateTime(body['date_modified_gmt'])
      ? { updatedAt: isoDateTime(`${String(body['date_modified_gmt'])}Z`) }
      : {}),
    data,
  });
}

function customerCommand(body: Record<string, unknown>): CommerceSyncCommand {
  const externalId = externalIdText(body['id']);
  const email = optionalText(body['email'], 500);
  const data = {
    ...(email && z.email().safeParse(email).success ? { email } : {}),
    ...(optionalText(body['first_name'], 150)
      ? { firstName: optionalText(body['first_name'], 150) }
      : {}),
    ...(optionalText(body['last_name'], 150)
      ? { lastName: optionalText(body['last_name'], 150) }
      : {}),
    ...(optionalText(body['username'], 300)
      ? { displayName: optionalText(body['username'], 300) }
      : {}),
  };
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'woocommerce',
    command: 'customer.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('woocommerce', 'customer.upsert', externalId, data),
    ...(isoDateTime(body['date_modified_gmt'])
      ? { updatedAt: isoDateTime(`${String(body['date_modified_gmt'])}Z`) }
      : {}),
    data,
  });
}

export function createWooCommerceConnector(options: WooCommerceConnectorOptions): Connector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());

  function parseSettings(settings: Record<string, unknown>): WooSettings {
    const parsed = settingsSchema.safeParse(settings);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    return parsed.data;
  }

  function apiBase(settings: WooSettings): string {
    return `${settings.storeUrl.replace(/\/+$/u, '')}/wp-json/wc/v3`;
  }

  async function call(input: {
    settings: Record<string, unknown>;
    secretReference: string | undefined;
    method: 'GET' | 'POST' | 'PUT';
    path: string;
    body?: unknown;
  }) {
    const settings = parseSettings(input.settings);
    const bundle = await resolveCredentialBundle(
      options.secretResolver,
      input.secretReference,
      credentialBundleSchema,
    );
    return commerceRequest({
      transport,
      timeoutMs,
      url: `${apiBase(settings)}/${input.path}`,
      method: input.method,
      headers: {
        authorization: `Basic ${Buffer.from(`${bundle.consumerKey}:${bundle.consumerSecret}`, 'utf8').toString('base64')}`,
        ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(input.body === undefined ? {} : { body: input.body }),
    });
  }

  async function storeCurrency(input: {
    settings: Record<string, unknown>;
    secretReference: string;
  }): Promise<string | undefined> {
    const response = await call({ ...input, method: 'GET', path: 'settings/general' });
    if (!Array.isArray(response.body)) throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    const currency = response.body
      .map((entry) => recordSchema.safeParse(entry).data)
      .find((entry) => entry?.['id'] === 'woocommerce_currency');
    return optionalText(currency?.['value'], 3)?.toUpperCase();
  }

  function normalize(headers: Headers, body: unknown): WebhookEnvelope {
    const deliveryId = headers.get('x-wc-webhook-delivery-id');
    const topic = headers.get('x-wc-webhook-topic');
    if (!deliveryId || !topic || !actionableTopics.has(topic)) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    const parsedBody = asRecord(body);
    const command = topic.startsWith('order.')
      ? orderCommand(parsedBody)
      : topic.startsWith('product.')
        ? productCommand(parsedBody, undefined)
        : customerCommand(parsedBody);
    return webhookEnvelopeSchema.parse({
      deliveryId,
      eventType: `woocommerce.${topic}`,
      ...(command.updatedAt ? { occurredAt: command.updatedAt } : {}),
      resource: {
        type: `woocommerce_${command.command.split('.')[0] ?? 'store'}`,
        providerId: command.externalId,
      },
      payload: command,
    });
  }

  return {
    manifest: woocommerceManifest,

    async verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const provided = headers.get('x-wc-webhook-signature');
      if (!provided || !secretReference) return false;
      if (settings && Object.keys(settings).length > 0) {
        const parsed = settingsSchema.safeParse(settings);
        if (!parsed.success) return false;
        const source = headers.get('x-wc-webhook-source');
        if (source) {
          let sourceOrigin: string;
          try {
            sourceOrigin = new URL(source).origin;
          } catch {
            return false;
          }
          if (sourceOrigin !== new URL(parsed.data.storeUrl).origin) return false;
        }
      }
      let bundle: CredentialBundle;
      try {
        bundle = await resolveCredentialBundle(
          options.secretResolver,
          secretReference,
          credentialBundleSchema,
        );
      } catch {
        return false;
      }
      return verifyBase64Hmac(bundle.webhookSecret, rawBody, provided);
    },

    identifyWebhook({ headers, body }) {
      const envelope = normalize(headers, body);
      return { deliveryId: envelope.deliveryId, eventType: envelope.eventType };
    },

    normalizeWebhook({ headers, body }): Promise<WebhookEnvelope> {
      return Promise.resolve(normalize(headers, body));
    },

    async validateConnection(input): Promise<void> {
      await storeCurrency(input);
    },

    async health(input): Promise<{ latencyMs: number }> {
      const started = Date.now();
      await storeCurrency(input);
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets(input): Promise<readonly ProviderAsset[]> {
      const settings = parseSettings(input.settings);
      const currency = await storeCurrency(input);
      const origin = new URL(settings.storeUrl).origin;
      return [
        {
          assetType: 'woocommerce_store',
          providerId: origin,
          name: origin,
          state: 'ACTIVE',
          attributes: { currency: currency ?? settings.defaultCurrency ?? null },
        },
      ];
    },

    async sync(input: IntegrationSyncRequest): Promise<IntegrationSyncResult> {
      const settings = parseSettings(input.settings);
      const cursor = syncCursorSchema.safeParse(input.cursor);
      if (!cursor.success) throw new ConnectorError('INVALID_REQUEST', false);
      const syncStartedAt = cursor.data.syncStartedAt ?? now().toISOString();
      const params = new URLSearchParams({
        per_page: String(commerceSyncPageSize),
        page: String(cursor.data.page),
        orderby: 'modified',
        order: 'asc',
      });
      if (input.kind === 'INCREMENTAL' && cursor.data.updatedSince) {
        params.set('modified_after', cursor.data.updatedSince);
      }
      const response = await call({
        settings: input.settings,
        secretReference: input.secretReference,
        method: 'GET',
        path: `${cursor.data.resource}?${params.toString()}`,
      });
      if (!Array.isArray(response.body)) throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
      const items = response.body.slice(0, commerceSyncPageSize).map(asRecord);
      const currency = settings.defaultCurrency;
      const commands = items.map((item) =>
        cursor.data.resource === 'products'
          ? productCommand(item, currency)
          : cursor.data.resource === 'orders'
            ? orderCommand(item)
            : customerCommand(item),
      );
      const totalPages = Number(response.headers.get('x-wp-totalpages') ?? '1') || 1;
      const resources = ['products', 'orders', 'customers'] as const;
      const nextResource = resources[resources.indexOf(cursor.data.resource) + 1];
      if (cursor.data.page < totalPages) {
        return {
          cursor: {
            resource: cursor.data.resource,
            page: cursor.data.page + 1,
            ...(cursor.data.updatedSince ? { updatedSince: cursor.data.updatedSince } : {}),
            syncStartedAt,
          },
          pages: 1,
          items: items.length,
          hasMore: true,
          commands,
        };
      }
      if (nextResource) {
        return {
          cursor: {
            resource: nextResource,
            page: 1,
            ...(cursor.data.updatedSince ? { updatedSince: cursor.data.updatedSince } : {}),
            syncStartedAt,
          },
          pages: 1,
          items: items.length,
          hasMore: true,
          commands,
        };
      }
      return {
        cursor: { resource: 'products', page: 1, updatedSince: syncStartedAt },
        pages: 1,
        items: items.length,
        hasMore: false,
        commands,
      };
    },

    supportedActionTypes: WOOCOMMERCE_SUPPORTED_ACTION_TYPES,

    async executeAction(input: ProviderActionRequest): Promise<ProviderActionResult> {
      if (JSON.stringify(input.input).length > maximumCommerceActionInputBytes) {
        throw new ConnectorError('INVALID_REQUEST', false);
      }
      const base = { settings: input.settings, secretReference: input.secretReference };
      let providerActionId: string;
      let result: Record<string, unknown> = { actionType: input.actionType };
      if (
        input.actionType === 'commerce.order.confirm' ||
        input.actionType === 'commerce.order.modify' ||
        input.actionType === 'commerce.order.cancel'
      ) {
        const action = parseActionInput(orderActionInputSchema, input.input);
        const path = `orders/${encodeURIComponent(action.externalOrderId)}`;
        if (input.actionType === 'commerce.order.modify') {
          const patch = z
            .object({
              status: z
                .enum(['pending', 'processing', 'on-hold', 'completed', 'cancelled'])
                .optional(),
              customerNote: z.string().max(5_000).optional(),
            })
            .strict()
            .safeParse(action.patch ?? {});
          if (!patch.success || Object.keys(patch.data).length === 0) {
            throw new ConnectorError('INVALID_REQUEST', false);
          }
          await call({
            ...base,
            method: 'PUT',
            path,
            body: {
              ...(patch.data.status ? { status: patch.data.status } : {}),
              ...(patch.data.customerNote ? { customer_note: patch.data.customerNote } : {}),
            },
          });
        } else {
          await call({
            ...base,
            method: 'PUT',
            path,
            body: {
              status: input.actionType === 'commerce.order.confirm' ? 'processing' : 'cancelled',
            },
          });
        }
        providerActionId = action.externalOrderId;
        result = { ...result, externalOrderId: action.externalOrderId };
      } else if (
        input.actionType === 'commerce.fulfillment.create' ||
        input.actionType === 'commerce.fulfillment.tracking_update'
      ) {
        const action = parseActionInput(fulfillmentActionInputSchema, input.input);
        await call({
          ...base,
          method: 'PUT',
          path: `orders/${encodeURIComponent(action.externalOrderId)}`,
          body: {
            ...(input.actionType === 'commerce.fulfillment.create' ? { status: 'completed' } : {}),
            meta_data: [
              { key: '_platform_tracking_number', value: action.trackingNumber },
              ...(action.trackingCompany
                ? [{ key: '_platform_tracking_company', value: action.trackingCompany }]
                : []),
              ...(action.trackingUrl
                ? [{ key: '_platform_tracking_url', value: action.trackingUrl }]
                : []),
            ],
          },
        });
        providerActionId = action.externalOrderId;
        result = {
          ...result,
          externalOrderId: action.externalOrderId,
          trackingUpdated: true,
        };
      } else if (input.actionType === 'commerce.refund.issue') {
        const action = parseActionInput(refundActionInputSchema, input.input);
        const response = await call({
          ...base,
          method: 'POST',
          path: `orders/${encodeURIComponent(action.externalOrderId)}/refunds`,
          body: {
            amount: minorToMoney(action.amountMinor),
            reason: action.reason,
            api_refund: true,
          },
        });
        const refund = asRecord(response.body);
        providerActionId = externalIdText(refund['id']);
        result = { ...result, externalRefundId: providerActionId, amountMinor: action.amountMinor };
      } else {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      return { providerActionId, result, completedAt: now().toISOString() };
    },
  };
}
