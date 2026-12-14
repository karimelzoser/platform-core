import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { currentTraceContext } from '@platform/observability';
import { apiMetrics, applyObservability } from './observability.js';

void test('request hook propagates traceparent into the handler context and RED metrics', async () => {
  const app = Fastify({ logger: false });
  applyObservability(app);
  app.get('/v1/customers/:id', () => {
    const context = currentTraceContext();
    return {
      traceId: context?.traceId ?? null,
      correlationId: context?.correlationId ?? null,
    };
  });
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const response = await app.inject({
    method: 'GET',
    url: '/v1/customers/11111111-1111-4111-8111-111111111111',
    headers: {
      traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
      'x-correlation-id': 'corr-123',
    },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { traceId, correlationId: 'corr-123' });
  assert.equal(response.headers['x-correlation-id'], 'corr-123');
  assert.match(
    String(response.headers.traceparent),
    new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, 'u'),
  );
  const metrics = apiMetrics.render();
  assert.match(
    metrics,
    /platform_http_requests_total\{method="GET",route="v1\/customers",service="api",status="2xx"\} [1-9]/u,
  );
  assert.ok(!metrics.includes('11111111-1111-4111-8111-111111111111'));
  await app.close();
});

void test('request hook derives a stable trace id from a UUID correlation id', async () => {
  const app = Fastify({ logger: false });
  applyObservability(app);
  app.get('/health/live', () => ({ ok: true }));
  const response = await app.inject({
    method: 'GET',
    url: '/health/live',
    headers: { 'x-correlation-id': '11111111-1111-4111-8111-111111111111' },
  });
  assert.match(
    String(response.headers.traceparent),
    /^00-11111111111141118111111111111111-[0-9a-f]{16}-01$/u,
  );
  await app.close();
});
