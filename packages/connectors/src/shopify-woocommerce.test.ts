import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ConnectorError, parseCommerceSyncCommand } from './index.js';
import { createEnvSecretResolver } from './secret-resolver.js';
import { createShopifyConnector } from './shopify.js';
import { createWooCommerceConnector } from './woocommerce.js';

/**
 * Contract tests against synthetic recorded-shape fixtures (workstream 7,
 * fourth increment). Shopify/WooCommerce request, response and webhook
 * shapes follow the documented Admin REST / wc/v3 shapes in `shopify.ts` /
 * `woocommerce.ts`. They are synthetic fixtures built for CI — NOT captured
 * production traffic and NOT staging certification. No real store
 * credentials exist in this environment; live proof remains owed.
 */

const shopifyBundle = { accessToken: 'test-shopify-token', webhookSecret: 'test-shopify-secret' };
const wooBundle = {
  consumerKey: 'ck_test',
  consumerSecret: 'cs_test',
  webhookSecret: 'test-woo-secret',
};
const environment = {
  PLATFORM_SECRET_SHOPIFY_TENANT_A: JSON.stringify(shopifyBundle),
  PLATFORM_SECRET_WOOCOMMERCE_TENANT_A: JSON.stringify(wooBundle),
};
const connectionId = '11111111-1111-4111-8111-111111111111';
const shopifySettings = { shopDomain: 'example-store.myshopify.com', defaultCurrency: 'EGP' };
const shopifySecret = 'secret://env/shopify/tenant-a';
const wooSettings = { storeUrl: 'https://store.example.com/shop', defaultCurrency: 'EGP' };
const wooSecret = 'secret://env/woocommerce/tenant-a';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

function stubTransport(respond: (request: RecordedRequest) => Response): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchStub = ((url: string | URL | Request, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    };
    requests.push(request);
    return Promise.resolve(respond(request));
  }) as typeof fetch;
  return { fetch: fetchStub, requests };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function shopifyWith(transport: typeof fetch) {
  return createShopifyConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
  });
}

function wooWith(transport: typeof fetch) {
  return createWooCommerceConnector({
    secretResolver: createEnvSecretResolver(environment),
    fetch: transport,
  });
}

const shopifyOrder = {
  id: 450789469,
  name: '#1001',
  currency: 'EGP',
  financial_status: 'paid',
  fulfillment_status: null,
  total_price: '250.00',
  total_discounts: '10.00',
  total_tax: '0.00',
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T11:00:00Z',
  customer: { id: 207119551 },
  shipping_lines: [{ price: '20.00' }],
  line_items: [
    {
      id: 466157049,
      product_id: 632910392,
      variant_id: 808950810,
      title: 'Synthetic Widget',
      sku: 'WID-1',
      quantity: 2,
      price: '120.00',
      total_discount: '10.00',
      tax_lines: [],
    },
  ],
};

const wooOrder = {
  id: 727,
  number: '727',
  currency: 'EGP',
  status: 'processing',
  total: '250.00',
  discount_total: '10.00',
  shipping_total: '20.00',
  total_tax: '0.00',
  customer_id: 25,
  date_created_gmt: '2026-12-01T10:00:00',
  date_modified_gmt: '2026-12-01T11:00:00',
  date_paid_gmt: '2026-12-01T10:05:00',
  line_items: [
    {
      id: 315,
      product_id: 93,
      variation_id: 0,
      name: 'Synthetic Widget',
      sku: 'WID-1',
      quantity: 2,
      price: 120,
      subtotal: '240.00',
      total: '230.00',
      total_tax: '0.00',
    },
  ],
};

// --- Shopify -------------------------------------------------------------

void test('shopify validate/discover hit shop.json with the token header only', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({
      shop: {
        name: 'Example Store',
        myshopify_domain: 'example-store.myshopify.com',
        currency: 'EGP',
      },
    }),
  );
  const connector = shopifyWith(transport);
  await connector.validateConnection({ settings: shopifySettings, secretReference: shopifySecret });
  const assets = await connector.discoverAssets?.({
    connectionId,
    settings: shopifySettings,
    secretReference: shopifySecret,
  });
  assert.equal(assets?.[0]?.providerId, 'example-store.myshopify.com');
  assert.equal(requests[0]?.url, 'https://example-store.myshopify.com/admin/api/2025-01/shop.json');
  assert.equal(requests[0]?.headers.get('x-shopify-access-token'), shopifyBundle.accessToken);
  assert.ok(!requests[0]?.url.includes(shopifyBundle.accessToken));
});

void test('shopify rejects non-myshopify domains and raw-token secret references', async () => {
  const connector = shopifyWith(stubTransport(() => jsonResponse({})).fetch);
  for (const shopDomain of [
    'evil.example.com',
    'example-store.myshopify.com.evil.com',
    '169.254.169.254',
  ]) {
    await assert.rejects(
      connector.validateConnection({
        settings: { shopDomain },
        secretReference: shopifySecret,
      }),
      (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
    );
  }
  await assert.rejects(
    connector.validateConnection({ settings: shopifySettings, secretReference: 'shpat_raw' }),
  );
});

void test('shopify webhook verifies base64 HMAC + shop domain and normalizes an order command', async () => {
  const connector = shopifyWith(stubTransport(() => jsonResponse({})).fetch);
  const rawBody = Buffer.from(JSON.stringify(shopifyOrder));
  const signature = createHmac('sha256', shopifyBundle.webhookSecret)
    .update(rawBody)
    .digest('base64');
  const headers = new Headers({
    'x-shopify-hmac-sha256': signature,
    'x-shopify-topic': 'orders/create',
    'x-shopify-webhook-id': 'wh-1',
    'x-shopify-shop-domain': 'example-store.myshopify.com',
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody,
      settings: shopifySettings,
      secretReference: shopifySecret,
    }),
    true,
  );
  const wrongDomain = new Headers(headers);
  wrongDomain.set('x-shopify-shop-domain', 'other.myshopify.com');
  assert.equal(
    await connector.verifyWebhook({
      headers: wrongDomain,
      rawBody,
      settings: shopifySettings,
      secretReference: shopifySecret,
    }),
    false,
  );
  const tampered = Buffer.from(JSON.stringify({ ...shopifyOrder, total_price: '1.00' }));
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody: tampered,
      settings: shopifySettings,
      secretReference: shopifySecret,
    }),
    false,
  );
  const envelope = await connector.normalizeWebhook({ headers, body: shopifyOrder });
  const command = parseCommerceSyncCommand(envelope);
  assert.equal(command?.command, 'order.upsert');
  assert.equal(command.externalId, '450789469');
  const orderData = command.data;
  assert.equal(orderData.totalMinor, 25_000);
  assert.equal(orderData.financialStatus, 'PAID');
  assert.equal(orderData.customerExternalId, '207119551');
  assert.equal(orderData.lines[0]?.unitPriceMinor, 12_000);
  // Idempotent: unchanged data re-normalizes to the same dedupe key.
  const again = parseCommerceSyncCommand(
    await connector.normalizeWebhook({ headers, body: shopifyOrder }),
  );
  assert.equal(again?.dedupeKey, command.dedupeKey);
});

void test('shopify sync pages products -> orders -> customers emitting canonical commands', async () => {
  const { fetch: transport, requests } = stubTransport((request) => {
    if (request.url.includes('/products.json')) {
      return jsonResponse(
        {
          products: [
            {
              id: 632910392,
              title: 'Synthetic Widget',
              vendor: 'Example',
              product_type: 'Widgets',
              status: 'active',
              updated_at: '2026-12-01T09:00:00Z',
              variants: [
                {
                  id: 808950810,
                  title: 'Default',
                  sku: 'WID-1',
                  price: '120.00',
                  inventory_quantity: 7,
                },
              ],
            },
          ],
        },
        200,
        {
          link: '<https://example-store.myshopify.com/admin/api/2025-01/products.json?page_info=abc123&limit=50>; rel="next"',
        },
      );
    }
    if (request.url.includes('/orders.json')) return jsonResponse({ orders: [shopifyOrder] });
    return jsonResponse({
      customers: [
        {
          id: 207119551,
          email: 'buyer@example.com',
          first_name: 'Synthetic',
          updated_at: '2026-12-01T08:00:00Z',
        },
      ],
    });
  });
  const connector = shopifyWith(transport);
  const first = await connector.sync?.({
    connectionId,
    kind: 'INITIAL',
    cursor: {},
    settings: shopifySettings,
    secretReference: shopifySecret,
  });
  assert.equal(first?.commands[0]?.command, 'product.upsert');
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor['pageInfo'], 'abc123');
  const second = await connector.sync?.({
    connectionId,
    kind: 'INITIAL',
    cursor: { resource: 'orders', syncStartedAt: '2026-12-02T00:00:00.000Z' },
    settings: shopifySettings,
    secretReference: shopifySecret,
  });
  assert.equal(second?.commands[0]?.command, 'order.upsert');
  assert.equal(second.cursor['resource'], 'customers');
  const third = await connector.sync?.({
    connectionId,
    kind: 'INITIAL',
    cursor: { resource: 'customers', syncStartedAt: '2026-12-02T00:00:00.000Z' },
    settings: shopifySettings,
    secretReference: shopifySecret,
  });
  assert.equal(third?.commands[0]?.command, 'customer.upsert');
  assert.equal(third.hasMore, false);
  assert.equal(third.cursor['updatedSince'], '2026-12-02T00:00:00.000Z');
  assert.ok(
    requests.every((request) => request.url.startsWith('https://example-store.myshopify.com/')),
  );
});

void test('shopify actions: cancel, fulfillment+tracking, refund; bounded errors', async () => {
  const { fetch: transport, requests } = stubTransport((request) => {
    if (request.url.includes('/fulfillments.json'))
      return jsonResponse({ fulfillment: { id: 255858046 } });
    if (request.url.includes('/refunds.json')) return jsonResponse({ refund: { id: 929361239 } });
    if (request.url.includes('/orders/450789469.json'))
      return jsonResponse({ order: shopifyOrder });
    return jsonResponse({});
  });
  const connector = shopifyWith(transport);
  const base = { connectionId, settings: shopifySettings, secretReference: shopifySecret };
  const confirm = await connector.executeAction?.({
    ...base,
    actionType: 'commerce.order.confirm',
    idempotencyKey: 'a1',
    input: { canonicalOrderId: connectionId, externalOrderId: '450789469' },
  });
  assert.equal(confirm?.result['confirmed'], true);
  await connector.executeAction?.({
    ...base,
    actionType: 'commerce.fulfillment.create',
    idempotencyKey: 'a2',
    input: {
      externalOrderId: '450789469',
      locationId: '905684977',
      trackingNumber: 'TRK-1',
      trackingCompany: 'Example Carrier',
    },
  });
  assert.equal(
    (requests.at(-1)?.body?.['fulfillment'] as Record<string, unknown>)['tracking_number'],
    'TRK-1',
  );
  const refund = await connector.executeAction?.({
    ...base,
    actionType: 'commerce.refund.issue',
    idempotencyKey: 'a3',
    input: {
      canonicalRefundId: connectionId,
      returnRequestId: connectionId,
      canonicalOrderId: connectionId,
      externalOrderId: '450789469',
      canonicalPaymentId: connectionId,
      externalPaymentId: '801038806',
      amountMinor: 12_000,
      currency: 'EGP',
      reason: 'Synthetic return',
    },
  });
  assert.equal(refund?.providerActionId, '929361239');
  const transactions = (requests.at(-1)?.body?.['refund'] as Record<string, unknown>)[
    'transactions'
  ] as Record<string, unknown>[];
  assert.equal(transactions[0]?.['amount'], '120.00');
  await assert.rejects(
    connector.executeAction?.({
      ...base,
      actionType: 'commerce.order.modify',
      idempotencyKey: 'a4',
      input: {
        canonicalOrderId: connectionId,
        externalOrderId: '450789469',
        patch: { total_price: '1.00' },
      },
    }) ?? Promise.resolve(),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  const failing = shopifyWith(
    stubTransport(() =>
      jsonResponse({ errors: `raw detail ${shopifyBundle.accessToken}` }, 429, {
        'retry-after': '30',
      }),
    ).fetch,
  );
  await assert.rejects(
    failing.validateConnection({ settings: shopifySettings, secretReference: shopifySecret }),
    (error: unknown) => {
      assert.ok(error instanceof ConnectorError);
      assert.equal(error.code, 'RATE_LIMITED');
      assert.equal(error.retryAfterSeconds, 30);
      assert.ok(!error.message.includes(shopifyBundle.accessToken));
      return true;
    },
  );
});

// --- WooCommerce ---------------------------------------------------------

void test('woocommerce validate/discover use Basic auth over the store HTTPS URL', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse([{ id: 'woocommerce_currency', value: 'EGP' }]),
  );
  const connector = wooWith(transport);
  await connector.validateConnection({ settings: wooSettings, secretReference: wooSecret });
  const assets = await connector.discoverAssets?.({
    connectionId,
    settings: wooSettings,
    secretReference: wooSecret,
  });
  assert.equal(assets?.[0]?.attributes['currency'], 'EGP');
  assert.equal(requests[0]?.url, 'https://store.example.com/shop/wp-json/wc/v3/settings/general');
  assert.equal(
    requests[0]?.headers.get('authorization'),
    `Basic ${Buffer.from(`${wooBundle.consumerKey}:${wooBundle.consumerSecret}`).toString('base64')}`,
  );
  assert.ok(!requests[0]?.url.includes(wooBundle.consumerSecret));
});

void test('woocommerce rejects private/plaintext/credentialed store URLs', async () => {
  const connector = wooWith(stubTransport(() => jsonResponse([])).fetch);
  for (const storeUrl of [
    'http://store.example.com',
    'https://127.0.0.1/shop',
    'https://169.254.169.254/latest/meta-data',
    'https://user:pass@store.example.com',
    'https://localhost/shop',
  ]) {
    await assert.rejects(
      connector.validateConnection({ settings: { storeUrl }, secretReference: wooSecret }),
      (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
    );
  }
});

void test('woocommerce webhook verifies base64 HMAC + source and normalizes an order command', async () => {
  const connector = wooWith(stubTransport(() => jsonResponse([])).fetch);
  const rawBody = Buffer.from(JSON.stringify(wooOrder));
  const signature = createHmac('sha256', wooBundle.webhookSecret).update(rawBody).digest('base64');
  const headers = new Headers({
    'x-wc-webhook-signature': signature,
    'x-wc-webhook-topic': 'order.updated',
    'x-wc-webhook-delivery-id': 'delivery-1',
    'x-wc-webhook-source': 'https://store.example.com/shop/',
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody,
      settings: wooSettings,
      secretReference: wooSecret,
    }),
    true,
  );
  const wrongSource = new Headers(headers);
  wrongSource.set('x-wc-webhook-source', 'https://other.example.com/');
  assert.equal(
    await connector.verifyWebhook({
      headers: wrongSource,
      rawBody,
      settings: wooSettings,
      secretReference: wooSecret,
    }),
    false,
  );
  // Unsigned ping payloads fail closed.
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers(),
      rawBody: Buffer.from('webhook_id=1'),
      settings: wooSettings,
      secretReference: wooSecret,
    }),
    false,
  );
  const command = parseCommerceSyncCommand(
    await connector.normalizeWebhook({ headers, body: wooOrder }),
  );
  assert.equal(command?.command, 'order.upsert');
  const orderData = command.data;
  assert.equal(orderData.totalMinor, 25_000);
  assert.equal(orderData.status, 'CONFIRMED');
  assert.equal(orderData.financialStatus, 'PAID');
  assert.equal(orderData.lines[0]?.discountMinor, 1_000);
});

void test('woocommerce sync pages resources with modified_after watermark', async () => {
  const { fetch: transport, requests } = stubTransport((request) => {
    if (request.url.includes('/products?')) {
      return jsonResponse(
        [
          {
            id: 93,
            name: 'Synthetic Widget',
            status: 'publish',
            sku: 'WID-1',
            price: '120.00',
            stock_quantity: 7,
            date_modified_gmt: '2026-12-01T09:00:00',
          },
        ],
        200,
        { 'x-wp-totalpages': '1' },
      );
    }
    if (request.url.includes('/orders?')) {
      return jsonResponse([wooOrder], 200, { 'x-wp-totalpages': '2' });
    }
    return jsonResponse(
      [
        {
          id: 25,
          email: 'buyer@example.com',
          first_name: 'Synthetic',
          date_modified_gmt: '2026-12-01T08:00:00',
        },
      ],
      200,
      { 'x-wp-totalpages': '1' },
    );
  });
  const connector = wooWith(transport);
  const first = await connector.sync?.({
    connectionId,
    kind: 'INCREMENTAL',
    cursor: { resource: 'products', page: 1, updatedSince: '2026-12-01T00:00:00.000Z' },
    settings: wooSettings,
    secretReference: wooSecret,
  });
  assert.equal(first?.commands[0]?.command, 'product.upsert');
  assert.ok(requests[0]?.url.includes('modified_after=2026-12-01T00%3A00%3A00.000Z'));
  const second = await connector.sync?.({
    connectionId,
    kind: 'INCREMENTAL',
    cursor: { resource: 'orders', page: 1, syncStartedAt: '2026-12-02T00:00:00.000Z' },
    settings: wooSettings,
    secretReference: wooSecret,
  });
  assert.equal(second?.commands[0]?.command, 'order.upsert');
  assert.equal(second.cursor['page'], 2);
  const third = await connector.sync?.({
    connectionId,
    kind: 'INITIAL',
    cursor: { resource: 'customers', page: 1, syncStartedAt: '2026-12-02T00:00:00.000Z' },
    settings: wooSettings,
    secretReference: wooSecret,
  });
  assert.equal(third?.commands[0]?.command, 'customer.upsert');
  assert.equal(third.hasMore, false);
});

void test('woocommerce actions: confirm/cancel status, tracking meta, refund; bounded errors', async () => {
  const { fetch: transport, requests } = stubTransport((request) =>
    request.url.includes('/refunds') ? jsonResponse({ id: 55 }) : jsonResponse({ id: 727 }),
  );
  const connector = wooWith(transport);
  const base = { connectionId, settings: wooSettings, secretReference: wooSecret };
  await connector.executeAction?.({
    ...base,
    actionType: 'commerce.order.confirm',
    idempotencyKey: 'b1',
    input: { canonicalOrderId: connectionId, externalOrderId: '727' },
  });
  assert.equal(requests.at(-1)?.body?.['status'], 'processing');
  await connector.executeAction?.({
    ...base,
    actionType: 'commerce.fulfillment.create',
    idempotencyKey: 'b2',
    input: { externalOrderId: '727', trackingNumber: 'TRK-9' },
  });
  assert.equal(requests.at(-1)?.body?.['status'], 'completed');
  const meta = requests.at(-1)?.body?.['meta_data'] as Record<string, unknown>[];
  assert.equal(meta[0]?.['value'], 'TRK-9');
  const refund = await connector.executeAction?.({
    ...base,
    actionType: 'commerce.refund.issue',
    idempotencyKey: 'b3',
    input: {
      canonicalRefundId: connectionId,
      returnRequestId: connectionId,
      canonicalOrderId: connectionId,
      externalOrderId: '727',
      canonicalPaymentId: connectionId,
      externalPaymentId: null,
      amountMinor: 5_050,
      currency: 'EGP',
      reason: 'Synthetic return',
    },
  });
  assert.equal(refund?.providerActionId, '55');
  assert.equal(requests.at(-1)?.body?.['amount'], '50.50');
  assert.equal(requests.at(-1)?.body?.['api_refund'], true);
  const failing = wooWith(
    stubTransport(() => jsonResponse({ message: `raw ${wooBundle.consumerSecret}` }, 401)).fetch,
  );
  await assert.rejects(
    failing.validateConnection({ settings: wooSettings, secretReference: wooSecret }),
    (error: unknown) => {
      assert.ok(error instanceof ConnectorError);
      assert.equal(error.code, 'AUTHENTICATION_FAILED');
      assert.ok(!error.message.includes(wooBundle.consumerSecret));
      return true;
    },
  );
});
