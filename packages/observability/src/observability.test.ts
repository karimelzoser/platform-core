import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, redactLogFields } from './logger.js';
import { MetricsRegistry, routeGroup, safeLabelValue } from './metrics.js';
import { evaluateReadiness, tcpTarget } from './health.js';
import {
  formatTraceparent,
  parseTraceparent,
  resolveTraceContext,
  runWithTraceContext,
  currentTraceContext,
  withSpan,
  createOtlpSpanExporter,
} from './trace.js';
import { metricsAccessAllowed, renderQueueSnapshot } from './queue-metrics.js';

void test('logger emits one JSON line and redacts secrets and PII', () => {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'api',
    level: 'debug',
    sink: (line) => lines.push(line),
    now: () => new Date('2026-12-14T00:00:00.000Z'),
  });
  logger.info('http_request_completed', {
    tenantId: '11111111-1111-4111-8111-111111111111',
    requestId: 'req-1',
    authorization: 'Bearer super-secret-token',
    email: 'customer@example.com',
    body: { card: '4242' },
    note: 'call +20 100 123 4567 or mail customer@example.com',
    statusCode: 200,
  });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(entry.service, 'api');
  assert.equal(entry.level, 'info');
  assert.equal(entry.event, 'http_request_completed');
  assert.equal(entry.tenantId, '11111111-1111-4111-8111-111111111111');
  assert.equal(entry.authorization, '[REDACTED]');
  assert.equal(entry.email, '[redacted]');
  assert.equal(entry.body, '[redacted]');
  assert.equal(entry.statusCode, 200);
  assert.ok(!String(entry.note).includes('customer@example.com'));
  assert.ok(!String(entry.note).includes('100 123'));
  assert.ok(!(lines[0] ?? '').includes('super-secret-token'));
});

void test('logger level filter and child bindings', () => {
  const lines: string[] = [];
  const logger = createLogger({ service: 'worker', level: 'warn', sink: (l) => lines.push(l) });
  logger.info('quiet_event');
  logger.child({ processor: 'outbox' }).error('loud_event');
  assert.equal(lines.length, 1);
  assert.equal((JSON.parse(lines[0] ?? '{}') as { processor?: string }).processor, 'outbox');
});

void test('redactLogFields masks credential-shaped values under plain keys', () => {
  const redacted = redactLogFields({ note: 'key prn_live_abcdefghij_secretpart here' });
  assert.ok(!String(redacted.note).includes('secretpart'));
});

void test('metrics exposition format, histogram buckets and process gauges', () => {
  const registry = new MetricsRegistry('api', Date.now() - 5000);
  registry.describe('platform_http_requests_total', 'HTTP requests');
  registry.increment('platform_http_requests_total', { route: 'v1/customers', status: '2xx' });
  registry.increment('platform_http_requests_total', { route: 'v1/customers', status: '2xx' });
  registry.observeDurationSeconds('platform_http_request_duration_seconds', 0.03, {
    route: 'v1/customers',
  });
  const text = registry.render();
  assert.match(text, /# TYPE platform_http_requests_total counter/u);
  assert.match(
    text,
    /platform_http_requests_total\{route="v1\/customers",service="api",status="2xx"\} 2/u,
  );
  assert.match(text, /platform_http_request_duration_seconds_bucket\{[^}]*le="0\.05"[^}]*\} 1/u);
  assert.match(text, /platform_http_request_duration_seconds_bucket\{[^}]*le="\+Inf"[^}]*\} 1/u);
  assert.match(text, /platform_http_request_duration_seconds_count\{[^}]*\} 1/u);
  assert.match(text, /platform_process_uptime_seconds\{service="api"\} [0-9.]+/u);
  assert.match(text, /platform_process_resident_memory_bytes/u);
});

void test('metric labels refuse identifying names and collapse identifying values', () => {
  const registry = new MetricsRegistry('api');
  assert.throws(() => {
    registry.increment('x_total', { tenantId: 'abc' });
  }, /forbidden/u);
  assert.throws(() => {
    registry.increment('x_total', { user_id: 'abc' });
  }, /forbidden/u);
  assert.equal(safeLabelValue('11111111-1111-4111-8111-111111111111'), 'other');
  assert.equal(safeLabelValue('customer@example.com'), 'other');
  assert.equal(safeLabelValue('123456789'), 'other');
  assert.equal(routeGroup('/v1/customers/11111111-1111-4111-8111-111111111111'), 'v1/customers');
  assert.equal(routeGroup('/health/ready'), 'health');
  assert.equal(routeGroup('/'), 'root');
});

void test('queue snapshot renders gauges without tenant labels', () => {
  const registry = new MetricsRegistry('worker');
  renderQueueSnapshot(registry, {
    outbox_unpublished: 7,
    outbox_failed: 1,
    outbox_oldest_unpublished_age_seconds: 42,
    automation_due: 3,
    webhook_deliveries_pending: 2,
    webhook_deliveries_dead: 1,
    developer_webhook_deliveries_pending: 4,
    developer_webhook_deliveries_dead: 0,
    stuck_open_dead_letters: 5,
    stuck_oldest_dead_letter_age_seconds: 3600,
    stuck_provider_actions: 1,
    stuck_dead_letter_provider_actions: 2,
  });
  const text = registry.render();
  assert.match(text, /platform_outbox_unpublished\{service="worker"\} 7/u);
  assert.match(text, /platform_queue_snapshot_ok\{service="worker"\} 1/u);
  assert.ok(!text.includes('tenant'));
  renderQueueSnapshot(registry, null);
  assert.match(registry.render(), /platform_queue_snapshot_ok\{service="worker"\} 0/u);
});

void test('metrics access: token required when configured, loopback only otherwise', () => {
  assert.equal(
    metricsAccessAllowed({
      token: 's3cret-token-value',
      authorization: 'Bearer s3cret-token-value',
      remoteAddress: '10.0.0.5',
    }),
    true,
  );
  assert.equal(
    metricsAccessAllowed({
      token: 's3cret-token-value',
      authorization: undefined,
      remoteAddress: '127.0.0.1',
    }),
    false,
  );
  assert.equal(
    metricsAccessAllowed({
      token: undefined,
      authorization: undefined,
      remoteAddress: '127.0.0.1',
    }),
    true,
  );
  assert.equal(
    metricsAccessAllowed({
      token: undefined,
      authorization: undefined,
      remoteAddress: '203.0.113.9',
    }),
    false,
  );
});

void test('readiness: critical failure is down, optional failure is degraded, unconfigured is neutral', async () => {
  const ok = await evaluateReadiness([
    { name: 'database', critical: true, check: () => Promise.resolve(true) },
    { name: 'gateway', critical: false },
  ]);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.ready, true);
  assert.equal(ok.components[1]?.status, 'not_configured');

  const degraded = await evaluateReadiness([
    { name: 'database', critical: true, check: () => Promise.resolve(true) },
    { name: 'gateway', critical: false, check: () => Promise.reject(new Error('down')) },
  ]);
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.ready, true);

  const down = await evaluateReadiness([
    { name: 'database', critical: true, check: () => Promise.resolve(false) },
  ]);
  assert.equal(down.status, 'down');
  assert.equal(down.ready, false);

  const timedOut = await evaluateReadiness([
    {
      name: 'database',
      critical: true,
      timeoutMs: 10,
      check: () => new Promise<boolean>(() => undefined),
    },
  ]);
  assert.equal(timedOut.status, 'down');
});

void test('tcpTarget parses host:port and URLs', () => {
  assert.deepEqual(tcpTarget('temporal:7233'), { host: 'temporal', port: 7233 });
  assert.deepEqual(tcpTarget('nats://user:pass@nats:4222'), { host: 'nats', port: 4222 });
  assert.equal(tcpTarget(undefined), undefined);
  assert.equal(tcpTarget('no-port'), undefined);
});

void test('traceparent round trip and deterministic derivation from correlation', () => {
  const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  assert.deepEqual(parseTraceparent(incoming), {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    parentSpanId: '00f067aa0ba902b7',
  });
  assert.equal(parseTraceparent('garbage'), undefined);
  assert.equal(parseTraceparent(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`), undefined);

  const context = resolveTraceContext({
    traceparent: incoming,
    correlationId: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(context.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.match(
    formatTraceparent(context),
    /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/u,
  );

  const derived = resolveTraceContext({
    traceparent: undefined,
    correlationId: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(derived.traceId, '11111111111141118111111111111111');
});

void test('withSpan logs timing with correlation fields and rethrows', async () => {
  const lines: string[] = [];
  const logger = createLogger({ service: 'api', sink: (l) => lines.push(l) });
  const registry = new MetricsRegistry('api');
  const context = resolveTraceContext({ traceparent: undefined, correlationId: 'req-9' });
  const result = await runWithTraceContext(context, async () => {
    assert.equal(currentTraceContext()?.correlationId, 'req-9');
    return withSpan('command.execute', { logger, metrics: registry }, () =>
      Promise.resolve('done'),
    );
  });
  assert.equal(result, 'done');
  const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(entry.event, 'span_completed');
  assert.equal(entry.span, 'command.execute');
  assert.equal(entry.traceId, context.traceId);
  assert.equal(typeof entry.durationMs, 'number');
  assert.match(registry.render(), /platform_span_duration_seconds_count/u);

  await assert.rejects(
    withSpan('provider.call', { logger }, () => Promise.reject(new Error('provider down'))),
    /provider down/u,
  );
  assert.equal((JSON.parse(lines[1] ?? '{}') as { event?: string }).event, 'span_failed');
});

void test('OTLP exporter posts OTLP JSON only when constructed (env-gated)', async () => {
  const posts: { url: string; body: string }[] = [];
  const exporter = createOtlpSpanExporter({
    endpoint: 'http://collector:4318/v1/traces',
    service: 'api',
    fetchFn: ((url: string, init: { body: string }) => {
      posts.push({ url, body: init.body });
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as typeof fetch,
  });
  exporter.export({
    name: 'command.execute',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    startedAtMs: 1_700_000_000_000,
    durationMs: 12.5,
    status: 'ok',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posts.length, 1);
  assert.match(posts[0]?.body ?? '', /4bf92f3577b34da6a3ce929d0e0e4736/u);
  assert.match(posts[0]?.body ?? '', /service\.name/u);
});
