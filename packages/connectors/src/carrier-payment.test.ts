import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createCarrierConnector } from './carrier.js';
import { ConnectorError, parsePaymentStatusEvent, parseShippingTrackingEvent } from './index.js';
import { containsCardDataKey, createPaymentConnector } from './payment.js';
import { createEnvSecretResolver } from './secret-resolver.js';

/**
 * Contract tests against synthetic shape fixtures (workstream 7, fifth
 * increment). Shapes are the documented generic carrier/payment shapes
 * in `carrier.ts` / `payment.ts` — NOT captured production traffic and
 * NOT staging certification. No real provider credentials exist here.
 */

const carrierBundle = {
  apiKey: 'test-carrier-api-key',
  webhookSecret: 'test-carrier-webhook-secret',
};
const paymentBundle = {
  apiKey: 'test-payment-api-key',
  webhookSecret: 'test-payment-webhook-secret',
};
const environment = {
  PLATFORM_SECRET_CARRIER_TENANT_A: JSON.stringify(carrierBundle),
  PLATFORM_SECRET_PAYMENT_TENANT_A: JSON.stringify(paymentBundle),
};
const connectionId = '11111111-1111-4111-8111-111111111111';
const shipmentId = '22222222-2222-4222-8222-222222222222';
const nowSeconds = 1_700_000_000;
const now = (): Date => new Date(nowSeconds * 1_000);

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

function signedHeader(secret: string, rawBody: string, timestamp = nowSeconds): string {
  const signature = createHmac('sha256', secret)
    .update(`${String(timestamp)}.`)
    .update(rawBody)
    .digest('hex');
  return `t=${String(timestamp)},v1=${signature}`;
}

const address = {
  name: 'Mona Customer',
  line1: '12 Nile Street',
  city: 'Cairo',
  countryCode: 'EG',
  phone: '+201012345678',
};

// --- Carrier -------------------------------------------------------------

const carrierSettings = { accountLabel: 'Main carrier', defaultServiceCode: 'STD' };
const carrierSecret = 'secret://env/carrier/tenant-a';

function carrierWith(transport: typeof fetch) {
  return createCarrierConnector({
    secretResolver: createEnvSecretResolver(environment),
    providerBaseUrl: 'https://api.carrier-provider.example',
    fetch: transport,
    now,
  });
}

void test('carrier rate quote maps canonical input and bounded quotes', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({
      quotes: [
        {
          service_code: 'STD',
          service_name: 'Standard',
          amount_minor: 4500,
          currency: 'EGP',
          transit_days: 2,
        },
      ],
    }),
  );
  const connector = carrierWith(transport);
  const result = await connector.executeAction?.({
    connectionId,
    actionType: 'shipping.rate.quote',
    idempotencyKey: 'quote-1',
    input: { origin: address, destination: address, packages: [{ weightGrams: 1200 }] },
    settings: carrierSettings,
    secretReference: carrierSecret,
  });
  assert.equal(requests[0]?.url, 'https://api.carrier-provider.example/v1/rates');
  assert.equal(requests[0]?.headers.get('authorization'), `Bearer ${carrierBundle.apiKey}`);
  assert.ok(requests[0]?.headers.get('idempotency-key'));
  assert.deepEqual(result?.result.quotes, [
    {
      serviceCode: 'STD',
      serviceName: 'Standard',
      amountMinor: 4500,
      currency: 'EGP',
      transitDays: 2,
    },
  ]);
});

void test('carrier label create returns worker-appliable tracking fields', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({
      id: 'shp_123',
      tracking_number: 'TRK123',
      tracking_url: 'https://track.example/TRK123',
      label_url: 'https://labels.example/shp_123.pdf',
      amount_minor: 4500,
      currency: 'EGP',
    }),
  );
  const connector = carrierWith(transport);
  const result = await connector.executeAction?.({
    connectionId,
    actionType: 'shipping.shipment.create_label',
    idempotencyKey: 'label-1',
    input: {
      canonicalShipmentId: shipmentId,
      destination: address,
      packages: [{ weightGrams: 1200 }],
      declaredValueMinor: 100000,
      currency: 'EGP',
    },
    settings: carrierSettings,
    secretReference: carrierSecret,
  });
  assert.equal(requests[0]?.body?.reference, shipmentId);
  assert.equal(result?.providerActionId, 'shp_123');
  assert.equal(result.result.externalShipmentId, 'shp_123');
  assert.equal(result.result.trackingNumber, 'TRK123');
  assert.equal(result.result.trackingUrl, 'https://track.example/TRK123');
});

void test('carrier shipment operations use the external reference and bounded errors', async () => {
  const { fetch: transport, requests } = stubTransport((request) =>
    request.url.endsWith('/cancel')
      ? jsonResponse({ error: 'raw provider detail' }, 429, { 'retry-after': '30' })
      : jsonResponse({ id: 'shp_123', status: 'PICKUP_SCHEDULED' }),
  );
  const connector = carrierWith(transport);
  const pickup = await connector.executeAction?.({
    connectionId,
    actionType: 'shipping.shipment.request_pickup',
    idempotencyKey: 'pickup-1',
    input: { canonicalShipmentId: shipmentId, externalShipmentId: 'shp_123' },
    settings: carrierSettings,
    secretReference: carrierSecret,
  });
  assert.equal(
    requests[0]?.url,
    'https://api.carrier-provider.example/v1/shipments/shp_123/pickup',
  );
  assert.equal(pickup?.result.status, 'PICKUP_SCHEDULED');
  await assert.rejects(
    connector.executeAction?.({
      connectionId,
      actionType: 'shipping.shipment.cancel_shipment',
      idempotencyKey: 'cancel-1',
      input: {
        canonicalShipmentId: shipmentId,
        externalShipmentId: 'shp_123',
        reason: 'customer request',
      },
      settings: carrierSettings,
      secretReference: carrierSecret,
    }) ?? Promise.reject(new Error('missing executeAction')),
    (error: unknown) =>
      error instanceof ConnectorError &&
      error.code === 'RATE_LIMITED' &&
      error.retryAfterSeconds === 30,
  );
  await assert.rejects(
    connector.executeAction?.({
      connectionId,
      actionType: 'shipping.shipment.reschedule_delivery',
      idempotencyKey: 'reschedule-1',
      input: { canonicalShipmentId: shipmentId },
      settings: carrierSettings,
      secretReference: carrierSecret,
    }) ?? Promise.reject(new Error('missing executeAction')),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
});

void test('carrier tracking webhook verifies signature and normalizes fan-out', async () => {
  const connector = carrierWith(stubTransport(() => jsonResponse({})).fetch);
  const body = {
    events: [
      {
        id: 'evt_1',
        event: 'shipment.tracking_updated',
        shipment_id: 'shp_123',
        tracking_number: 'TRK123',
        status: 'IN_TRANSIT',
        location_name: 'Cairo hub',
        country_code: 'EG',
        occurred_at: '2023-11-14T22:13:20.000Z',
      },
      {
        id: 'evt_1',
        event: 'shipment.tracking_updated',
        shipment_id: 'shp_123',
        tracking_number: 'TRK123',
        status: 'IN_TRANSIT',
        occurred_at: '2023-11-14T22:13:20.000Z',
      },
    ],
  };
  const rawBody = JSON.stringify(body);
  const headers = new Headers({
    'x-platform-carrier-signature': signedHeader(carrierBundle.webhookSecret, rawBody),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody: Buffer.from(rawBody),
      settings: carrierSettings,
      secretReference: carrierSecret,
    }),
    true,
  );
  assert.equal(
    await connector.verifyWebhook({
      headers: new Headers({ 'x-platform-carrier-signature': signedHeader('wrong', rawBody) }),
      rawBody: Buffer.from(rawBody),
      settings: carrierSettings,
      secretReference: carrierSecret,
    }),
    false,
  );
  const envelopes = await connector.normalizeWebhooks?.({ headers, body });
  assert.equal(envelopes?.length, 1);
  const event = envelopes[0] ? parseShippingTrackingEvent(envelopes[0]) : undefined;
  assert.equal(event?.status, 'IN_TRANSIT');
  assert.equal(event.externalShipmentId, 'shp_123');
  assert.ok(event.dedupeKey.startsWith('generic-carrier:tracking:'));
});

// --- Payment -------------------------------------------------------------

const paymentSettings = {
  accountLabel: 'Main payments',
  defaultCurrency: 'EGP',
  successUrl: 'https://shop.example/checkout/success',
  cancelUrl: 'https://shop.example/checkout/cancel',
};
const paymentSecret = 'secret://env/payment/tenant-a';

function paymentWith(transport: typeof fetch) {
  return createPaymentConnector({
    secretResolver: createEnvSecretResolver(environment),
    providerBaseUrl: 'https://api.payment-provider.example',
    fetch: transport,
    now,
  });
}

void test('payment checkout create returns a hosted URL with idempotency', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({
      id: 'pay_123',
      url: 'https://checkout.payment-provider.example/pay_123',
      status: 'OPEN',
    }),
  );
  const connector = paymentWith(transport);
  const result = await connector.executeAction?.({
    connectionId,
    actionType: 'payment.checkout.create',
    idempotencyKey: 'checkout-1',
    input: { amountMinor: 100000, description: 'Order 1001', reference: 'order-1001' },
    settings: paymentSettings,
    secretReference: paymentSecret,
  });
  assert.equal(requests[0]?.url, 'https://api.payment-provider.example/v1/checkout/sessions');
  assert.equal(requests[0]?.body?.currency, 'EGP');
  assert.equal(requests[0]?.body?.success_url, paymentSettings.successUrl);
  assert.ok(requests[0]?.headers.get('idempotency-key'));
  assert.equal(result?.result.externalPaymentId, 'pay_123');
  assert.equal(result.result.checkoutUrl, 'https://checkout.payment-provider.example/pay_123');
});

void test('payment refund issues against the provider payment id', async () => {
  const { fetch: transport, requests } = stubTransport(() =>
    jsonResponse({ id: 'ref_1', status: 'SUCCEEDED', amount_minor: 50000, currency: 'EGP' }),
  );
  const connector = paymentWith(transport);
  const result = await connector.executeAction?.({
    connectionId,
    actionType: 'payment.refund.issue',
    idempotencyKey: 'refund-1',
    input: { externalPaymentId: 'pay_123', amountMinor: 50000, reason: 'returned item' },
    settings: paymentSettings,
    secretReference: paymentSecret,
  });
  assert.equal(requests[0]?.body?.payment_id, 'pay_123');
  assert.equal(result?.result.externalRefundId, 'ref_1');
  assert.equal(result.result.status, 'SUCCEEDED');
});

void test('payment adapter rejects card data before any provider call (PCI boundary)', async () => {
  const { fetch: transport, requests } = stubTransport(() => jsonResponse({}));
  const connector = paymentWith(transport);
  assert.equal(containsCardDataKey({ nested: [{ card_number: 'x' }] }), true);
  assert.equal(containsCardDataKey({ amountMinor: 100 }), false);
  await assert.rejects(
    connector.executeAction?.({
      connectionId,
      actionType: 'payment.checkout.create',
      idempotencyKey: 'checkout-card',
      input: { amountMinor: 100000, card: { number: '4111111111111111' } },
      settings: paymentSettings,
      secretReference: paymentSecret,
    }) ?? Promise.reject(new Error('missing executeAction')),
    (error: unknown) => error instanceof ConnectorError && error.code === 'INVALID_REQUEST',
  );
  assert.equal(requests.length, 0);
});

void test('payment status webhook verifies signature and normalizes', async () => {
  const connector = paymentWith(stubTransport(() => jsonResponse({})).fetch);
  const body = {
    id: 'evt_pay_1',
    event: 'payment.status_updated',
    payment_id: 'pay_123',
    status: 'CAPTURED',
    amount_minor: 100000,
    currency: 'EGP',
    reference: 'order-1001',
    occurred_at: '2023-11-14T22:13:20.000Z',
  };
  const rawBody = JSON.stringify(body);
  const headers = new Headers({
    'x-platform-payment-signature': signedHeader(paymentBundle.webhookSecret, rawBody),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers,
      rawBody: Buffer.from(rawBody),
      settings: paymentSettings,
      secretReference: paymentSecret,
    }),
    true,
  );
  // Stale timestamp is rejected even with a valid signature.
  const stale = new Headers({
    'x-platform-payment-signature': signedHeader(
      paymentBundle.webhookSecret,
      rawBody,
      nowSeconds - 10_000,
    ),
  });
  assert.equal(
    await connector.verifyWebhook({
      headers: stale,
      rawBody: Buffer.from(rawBody),
      settings: paymentSettings,
      secretReference: paymentSecret,
    }),
    false,
  );
  const envelope = await connector.normalizeWebhook({ headers, body });
  const event = parsePaymentStatusEvent(envelope);
  assert.equal(event?.status, 'CAPTURED');
  assert.equal(event.externalPaymentId, 'pay_123');
  assert.equal(event.amountMinor, 100000);
});

void test('carrier and payment reject non-HTTPS operator origins and raw secrets', async () => {
  assert.throws(
    () =>
      createCarrierConnector({
        secretResolver: createEnvSecretResolver(environment),
        providerBaseUrl: 'http://api.carrier-provider.example',
      }),
    /must be HTTPS/,
  );
  const connector = paymentWith(stubTransport(() => jsonResponse({ id: 'acct_1' })).fetch);
  await assert.rejects(
    connector.validateConnection({ settings: paymentSettings, secretReference: 'raw-token' }),
  );
  await connector.validateConnection({ settings: paymentSettings, secretReference: paymentSecret });
});
