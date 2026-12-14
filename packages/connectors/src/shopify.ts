import type { ConnectorManifest } from '@platform/contracts';
import { z } from 'zod';
import {
  COMMERCE_SUPPORTED_ACTION_TYPES,
  commerceCommandDedupeKey,
  commerceRequest,
  commerceSyncPageSize,
  externalIdText,
  fulfillmentActionInputSchema,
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
 * Real Shopify adapter (workstream 7, fourth increment), separate from the
 * `development-shopify-public-app` fixture. Registers only when
 * `ENABLE_SHOPIFY_CONNECTOR=true`; otherwise production has no Shopify
 * route (fail closed, never a fixture fallback).
 *
 * - Settings: `shopDomain` (strict `*.myshopify.com` only — the provider
 *   host is never tenant-chosen, so there is no SSRF surface), optional
 *   `apiVersion` (default 2025-01), optional `defaultCurrency`.
 * - Bundle `{accessToken, webhookSecret}` behind a `secret://` reference
 *   only, resolved at provider-call time. The access token is the offline
 *   Admin API token from the (not yet implemented) OAuth install flow;
 *   `webhookSecret` is the app client secret Shopify signs webhooks with.
 * - Transport: versioned Admin REST API (`X-Shopify-Access-Token`).
 * - Webhooks: `X-Shopify-Hmac-Sha256` base64 HMAC of the raw body,
 *   `X-Shopify-Shop-Domain` must match the connection when settings are
 *   known; order/product/customer topics normalize to canonical
 *   `commerce.sync_command`s, `app/uninstalled` to `store.uninstalled`.
 * - Sync: one bounded page per run across products -> orders -> customers
 *   (cursor pagination via `page_info` extracted from the Link header —
 *   arbitrary URLs are never followed), emitting canonical commands.
 *   Incremental runs filter `updated_at_min` from the cursor watermark.
 * - Actions through the committed provider-action ledger:
 *   confirm/modify/cancel, fulfillment create + tracking update, refund
 *   issue (requires the mapped external payment/transaction id).
 *   Shopify has no order-confirm transition, so confirm verifies the
 *   order exists and is not cancelled instead of inventing a mutation.
 *
 * Honest limits: contract tests use synthetic recorded-shape fixtures;
 * staging certification with a real Shopify store/app is still owed and
 * enabling the flag is not a production claim. OAuth install/token
 * lifecycle, webhook subscription management, GraphQL/bulk operations and
 * protected-customer-data approval are not implemented.
 */

export const SHOPIFY_CONNECTOR_KEY = 'shopify-public-app';
export const SHOPIFY_SUPPORTED_ACTION_TYPES = COMMERCE_SUPPORTED_ACTION_TYPES;

export const shopifyManifest: ConnectorManifest = {
  key: SHOPIFY_CONNECTOR_KEY,
  version: '1.0.0',
  category: 'COMMERCE',
  capabilities: ['webhooks', 'sync', 'provider.assets', 'provider.actions'],
  credentialSchema: {
    type: 'secret-reference',
    description:
      'secret:// reference to a JSON bundle {accessToken, webhookSecret}; resolved at provider-call time only',
  },
  settingsSchema: {
    type: 'object',
    required: ['shopDomain'],
    properties: {
      shopDomain: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*\\.myshopify\\.com$' },
      apiVersion: { type: 'string', pattern: '^20[0-9]{2}-((01)|(04)|(07)|(10))$' },
      defaultCurrency: { type: 'string', pattern: '^[A-Z]{3}$' },
      storeId: { type: 'string', format: 'uuid' },
    },
    additionalProperties: false,
  },
};

export interface ShopifyConnectorOptions {
  secretResolver: SecretResolver;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => Date;
}

const settingsSchema = z
  .object({
    shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/u),
    apiVersion: z
      .string()
      .regex(/^20\d{2}-((01)|(04)|(07)|(10))$/u)
      .default('2025-01'),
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
type ShopifySettings = z.infer<typeof settingsSchema>;

const credentialBundleSchema = z
  .object({
    accessToken: z.string().min(1).max(4_096),
    webhookSecret: z.string().min(1).max(4_096),
  })
  .strict();
type CredentialBundle = z.infer<typeof credentialBundleSchema>;

const recordSchema = z.record(z.string(), z.unknown());
const syncCursorSchema = z
  .object({
    resource: z.enum(['products', 'orders', 'customers']).default('products'),
    pageInfo: z.string().min(1).max(4_000).optional(),
    updatedSince: z.iso.datetime().optional(),
    syncStartedAt: z.iso.datetime().optional(),
  })
  .strict();

const actionableTopics = new Set([
  'orders/create',
  'orders/updated',
  'orders/paid',
  'orders/fulfilled',
  'orders/cancelled',
  'products/create',
  'products/update',
  'customers/create',
  'customers/update',
  'app/uninstalled',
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
  const status =
    body['status'] === 'active' ? 'ACTIVE' : body['status'] === 'archived' ? 'ARCHIVED' : 'DRAFT';
  const variants = asArray(body['variants']).map((variant) => ({
    externalId: externalIdText(variant['id']),
    title: optionalText(variant['title'], 500) ?? 'Default',
    ...(optionalText(variant['sku'], 300) ? { sku: optionalText(variant['sku'], 300) } : {}),
    priceMinor: moneyToMinor(variant['price'] ?? '0'),
    ...(currency ? { currency } : {}),
    ...(typeof variant['inventory_quantity'] === 'number'
      ? { inventoryQuantity: Math.trunc(variant['inventory_quantity']) }
      : {}),
  }));
  const data = {
    title: optionalText(body['title'], 500) ?? 'Untitled product',
    ...(optionalText(body['vendor'], 300) ? { vendor: optionalText(body['vendor'], 300) } : {}),
    ...(optionalText(body['product_type'], 300)
      ? { productType: optionalText(body['product_type'], 300) }
      : {}),
    status,
    variants:
      variants.length > 0
        ? variants
        : [{ externalId, title: 'Default', priceMinor: 0, ...(currency ? { currency } : {}) }],
  } as const;
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'shopify',
    command: 'product.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('shopify', 'product.upsert', externalId, data),
    ...(isoDateTime(body['updated_at']) ? { updatedAt: isoDateTime(body['updated_at']) } : {}),
    data,
  });
}

function orderCommand(body: Record<string, unknown>): CommerceSyncCommand {
  const externalId = externalIdText(body['id']);
  const currency = optionalText(body['currency'], 3)?.toUpperCase() ?? '';
  const financial = optionalText(body['financial_status'], 100) ?? 'pending';
  const fulfillment = optionalText(body['fulfillment_status'], 100) ?? '';
  const customer = recordSchema.safeParse(body['customer']).data;
  const lines = asArray(body['line_items']).map((line) => ({
    ...(line['id'] !== undefined ? { externalId: externalIdText(line['id']) } : {}),
    ...(line['product_id'] != null
      ? { productExternalId: externalIdText(line['product_id']) }
      : {}),
    ...(line['variant_id'] != null
      ? { variantExternalId: externalIdText(line['variant_id']) }
      : {}),
    ...(optionalText(line['sku'], 300) ? { sku: optionalText(line['sku'], 300) } : {}),
    title: optionalText(line['title'], 500) ?? 'Item',
    quantity: Math.max(1, Math.trunc(Number(line['quantity'] ?? 1)) || 1),
    unitPriceMinor: moneyToMinor(line['price'] ?? '0'),
    discountMinor: moneyToMinor(line['total_discount'] ?? '0'),
    taxMinor: asArray(line['tax_lines']).reduce(
      (sum, tax) => sum + moneyToMinor(tax['price'] ?? '0'),
      0,
    ),
  }));
  const data = {
    orderNumber: optionalText(body['name'], 200) ?? externalId,
    currency,
    status: body['cancelled_at']
      ? 'CANCELLED'
      : body['closed_at']
        ? 'CLOSED'
        : financial === 'pending'
          ? 'PENDING'
          : 'CONFIRMED',
    financialStatus:
      financial === 'paid'
        ? 'PAID'
        : financial === 'authorized'
          ? 'AUTHORIZED'
          : financial === 'partially_paid'
            ? 'PARTIALLY_PAID'
            : financial === 'partially_refunded'
              ? 'PARTIALLY_REFUNDED'
              : financial === 'refunded'
                ? 'REFUNDED'
                : financial === 'voided'
                  ? 'VOIDED'
                  : 'PENDING',
    fulfillmentStatus: body['cancelled_at']
      ? 'CANCELLED'
      : fulfillment === 'fulfilled'
        ? 'FULFILLED'
        : fulfillment === 'partial'
          ? 'PARTIAL'
          : 'UNFULFILLED',
    totalMinor: moneyToMinor(body['total_price'] ?? '0'),
    shippingMinor: asArray(body['shipping_lines']).reduce(
      (sum, line) => sum + moneyToMinor(line['price'] ?? '0'),
      0,
    ),
    discountMinor: moneyToMinor(body['total_discounts'] ?? '0'),
    taxMinor: moneyToMinor(body['total_tax'] ?? '0'),
    ...(isoDateTime(body['created_at']) ? { placedAt: isoDateTime(body['created_at']) } : {}),
    ...(customer?.['id'] != null ? { customerExternalId: externalIdText(customer['id']) } : {}),
    lines,
  } as const;
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'shopify',
    command: 'order.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('shopify', 'order.upsert', externalId, data),
    ...(isoDateTime(body['updated_at']) ? { updatedAt: isoDateTime(body['updated_at']) } : {}),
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
    ...(optionalText(body['phone'], 100) ? { phone: optionalText(body['phone'], 100) } : {}),
  };
  return parseCommerceCommand({
    kind: 'commerce.sync_command',
    provider: 'shopify',
    command: 'customer.upsert',
    externalId,
    dedupeKey: commerceCommandDedupeKey('shopify', 'customer.upsert', externalId, data),
    ...(isoDateTime(body['updated_at']) ? { updatedAt: isoDateTime(body['updated_at']) } : {}),
    data,
  });
}

export function createShopifyConnector(options: ShopifyConnectorOptions): Connector {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());

  function parseSettings(settings: Record<string, unknown>): ShopifySettings {
    const parsed = settingsSchema.safeParse(settings);
    if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
    return parsed.data;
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
      url: `https://${settings.shopDomain}/admin/api/${settings.apiVersion}/${input.path}`,
      method: input.method,
      headers: {
        'x-shopify-access-token': bundle.accessToken,
        ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(input.body === undefined ? {} : { body: input.body }),
    });
  }

  async function shop(input: { settings: Record<string, unknown>; secretReference: string }) {
    const settings = parseSettings(input.settings);
    const response = await call({ ...input, method: 'GET', path: 'shop.json' });
    const shopBody = asRecord(asRecord(response.body)['shop']);
    const domain = optionalText(shopBody['myshopify_domain'], 500);
    if (domain && domain.toLowerCase() !== settings.shopDomain) {
      throw new ConnectorError('AUTHENTICATION_FAILED', false);
    }
    return shopBody;
  }

  function normalize(headers: Headers, body: unknown): WebhookEnvelope {
    const deliveryId = headers.get('x-shopify-webhook-id');
    const topic = headers.get('x-shopify-topic');
    if (!deliveryId || !topic || !actionableTopics.has(topic)) {
      throw new ConnectorError('INVALID_REQUEST', false);
    }
    const parsedBody = asRecord(body);
    let command: CommerceSyncCommand;
    if (topic === 'app/uninstalled') {
      const externalId = optionalText(parsedBody['myshopify_domain'], 500) ?? 'unknown-shop';
      command = parseCommerceCommand({
        kind: 'commerce.sync_command',
        provider: 'shopify',
        command: 'store.uninstalled',
        externalId,
        dedupeKey: commerceCommandDedupeKey('shopify', 'store.uninstalled', externalId, {}),
        data: {},
      });
    } else if (topic.startsWith('orders/')) {
      command = orderCommand(parsedBody);
    } else if (topic.startsWith('products/')) {
      command = productCommand(parsedBody, undefined);
    } else {
      command = customerCommand(parsedBody);
    }
    return webhookEnvelopeSchema.parse({
      deliveryId,
      eventType: `shopify.${topic.replaceAll('/', '.')}`,
      ...(command.updatedAt ? { occurredAt: command.updatedAt } : {}),
      resource: {
        type: `shopify_${command.command.split('.')[0] ?? 'store'}`,
        providerId: command.externalId,
      },
      payload: command,
    });
  }

  return {
    manifest: shopifyManifest,

    async verifyWebhook({ headers, rawBody, settings, secretReference }): Promise<boolean> {
      const provided = headers.get('x-shopify-hmac-sha256');
      if (!provided || !secretReference) return false;
      if (settings && Object.keys(settings).length > 0) {
        const parsed = settingsSchema.safeParse(settings);
        if (!parsed.success) return false;
        const domain = headers.get('x-shopify-shop-domain');
        if (!domain || domain.toLowerCase() !== parsed.data.shopDomain) return false;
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
      await shop(input);
    },

    async health(input): Promise<{ latencyMs: number }> {
      const started = Date.now();
      await shop(input);
      return { latencyMs: Math.max(0, Date.now() - started) };
    },

    async discoverAssets(input): Promise<readonly ProviderAsset[]> {
      const settings = parseSettings(input.settings);
      const shopBody = await shop(input);
      return [
        {
          assetType: 'shopify_shop',
          providerId: settings.shopDomain,
          name: optionalText(shopBody['name'], 500) ?? settings.shopDomain,
          state: 'ACTIVE',
          attributes: {
            apiVersion: settings.apiVersion,
            currency: optionalText(shopBody['currency'], 3) ?? settings.defaultCurrency ?? null,
          },
        },
      ];
    },

    async sync(input: IntegrationSyncRequest): Promise<IntegrationSyncResult> {
      const settings = parseSettings(input.settings);
      const cursor = syncCursorSchema.safeParse(input.cursor);
      if (!cursor.success) throw new ConnectorError('INVALID_REQUEST', false);
      const syncStartedAt = cursor.data.syncStartedAt ?? now().toISOString();
      const params = new URLSearchParams({ limit: String(commerceSyncPageSize) });
      if (cursor.data.pageInfo) {
        params.set('page_info', cursor.data.pageInfo);
      } else if (input.kind === 'INCREMENTAL' && cursor.data.updatedSince) {
        params.set('updated_at_min', cursor.data.updatedSince);
      }
      if (cursor.data.resource === 'orders') params.set('status', 'any');
      const response = await call({
        settings: input.settings,
        secretReference: input.secretReference,
        method: 'GET',
        path: `${cursor.data.resource}.json?${params.toString()}`,
      });
      const items = asArray(asRecord(response.body)[cursor.data.resource]);
      const currency = settings.defaultCurrency;
      const commands = items.map((item) =>
        cursor.data.resource === 'products'
          ? productCommand(item, currency)
          : cursor.data.resource === 'orders'
            ? orderCommand(item)
            : customerCommand(item),
      );
      // Only the page_info token is extracted; the Link URL is never followed.
      const link = response.headers.get('link') ?? '';
      const next = /<[^>]*[?&]page_info=([^&>]+)[^>]*>;\s*rel="next"/u.exec(link)?.[1];
      const resources = ['products', 'orders', 'customers'] as const;
      const nextResource = resources[resources.indexOf(cursor.data.resource) + 1];
      if (next) {
        return {
          cursor: {
            resource: cursor.data.resource,
            pageInfo: decodeURIComponent(next),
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
        cursor: { resource: 'products', updatedSince: syncStartedAt },
        pages: 1,
        items: items.length,
        hasMore: false,
        commands,
      };
    },

    supportedActionTypes: SHOPIFY_SUPPORTED_ACTION_TYPES,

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
        const orderId = encodeURIComponent(action.externalOrderId);
        if (input.actionType === 'commerce.order.confirm') {
          const response = await call({ ...base, method: 'GET', path: `orders/${orderId}.json` });
          const order = asRecord(asRecord(response.body)['order']);
          if (order['cancelled_at']) throw new ConnectorError('INVALID_REQUEST', false);
          providerActionId = action.externalOrderId;
          result = { ...result, externalOrderId: action.externalOrderId, confirmed: true };
        } else if (input.actionType === 'commerce.order.cancel') {
          await call({ ...base, method: 'POST', path: `orders/${orderId}/cancel.json`, body: {} });
          providerActionId = action.externalOrderId;
          result = { ...result, externalOrderId: action.externalOrderId, cancelled: true };
        } else {
          const patch = z
            .object({
              note: z.string().max(5_000).optional(),
              tags: z.string().max(1_000).optional(),
              email: z.email().max(500).optional(),
            })
            .strict()
            .safeParse(action.patch ?? {});
          if (!patch.success || Object.keys(patch.data).length === 0) {
            throw new ConnectorError('INVALID_REQUEST', false);
          }
          await call({
            ...base,
            method: 'PUT',
            path: `orders/${orderId}.json`,
            body: { order: { id: action.externalOrderId, ...patch.data } },
          });
          providerActionId = action.externalOrderId;
          result = { ...result, externalOrderId: action.externalOrderId, modified: true };
        }
      } else if (
        input.actionType === 'commerce.fulfillment.create' ||
        input.actionType === 'commerce.fulfillment.tracking_update'
      ) {
        const action = parseActionInput(fulfillmentActionInputSchema, input.input);
        const tracking = {
          number: action.trackingNumber,
          ...(action.trackingCompany ? { company: action.trackingCompany } : {}),
          ...(action.trackingUrl ? { url: action.trackingUrl } : {}),
        };
        if (input.actionType === 'commerce.fulfillment.create') {
          if (!action.locationId) throw new ConnectorError('INVALID_REQUEST', false);
          const response = await call({
            ...base,
            method: 'POST',
            path: `orders/${encodeURIComponent(action.externalOrderId)}/fulfillments.json`,
            body: {
              fulfillment: {
                location_id: action.locationId,
                tracking_number: action.trackingNumber,
                ...(action.trackingCompany ? { tracking_company: action.trackingCompany } : {}),
                ...(action.trackingUrl ? { tracking_url: action.trackingUrl } : {}),
                notify_customer: action.notifyCustomer,
                ...(action.lineItems
                  ? {
                      line_items: action.lineItems.map((line) => ({
                        id: line.externalLineId,
                        quantity: line.quantity,
                      })),
                    }
                  : {}),
              },
            },
          });
          const fulfillment = asRecord(asRecord(response.body)['fulfillment']);
          providerActionId = externalIdText(fulfillment['id']);
          result = { ...result, externalFulfillmentId: providerActionId };
        } else {
          if (!action.externalFulfillmentId) throw new ConnectorError('INVALID_REQUEST', false);
          await call({
            ...base,
            method: 'POST',
            path: `fulfillments/${encodeURIComponent(action.externalFulfillmentId)}/update_tracking.json`,
            body: {
              fulfillment: { tracking_info: tracking, notify_customer: action.notifyCustomer },
            },
          });
          providerActionId = action.externalFulfillmentId;
          result = { ...result, externalFulfillmentId: providerActionId, trackingUpdated: true };
        }
      } else if (input.actionType === 'commerce.refund.issue') {
        const action = parseActionInput(refundActionInputSchema, input.input);
        if (!action.externalPaymentId) throw new ConnectorError('INVALID_REQUEST', false);
        const response = await call({
          ...base,
          method: 'POST',
          path: `orders/${encodeURIComponent(action.externalOrderId)}/refunds.json`,
          body: {
            refund: {
              currency: action.currency,
              notify: false,
              note: action.reason,
              transactions: [
                {
                  parent_id: action.externalPaymentId,
                  amount: minorToMoney(action.amountMinor),
                  kind: 'refund',
                },
              ],
            },
          },
        });
        const refund = asRecord(asRecord(response.body)['refund']);
        providerActionId = externalIdText(refund['id']);
        result = { ...result, externalRefundId: providerActionId, amountMinor: action.amountMinor };
      } else {
        throw new ConnectorError('UNSUPPORTED_OPERATION', false);
      }
      return { providerActionId, result, completedAt: now().toISOString() };
    },
  };
}
