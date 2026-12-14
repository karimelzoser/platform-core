import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  apiKeyRateLimitKey,
  applyAbuseControls,
  classifyRoute,
  FixedWindowRateLimiter,
  resolveCorrelationId,
  type AbuseControlConfig,
} from './http-abuse-controls.js';

const baseConfig: AbuseControlConfig = {
  APP_ENV: 'production',
  CORS_ALLOWED_ORIGINS: ['https://app.example.com'],
  RATE_LIMIT_GLOBAL_PER_MINUTE: 1_000,
  RATE_LIMIT_WEBHOOK_PER_MINUTE: 2,
  RATE_LIMIT_AUTH_PER_MINUTE: 2,
};

function buildApp(overrides: Partial<AbuseControlConfig> = {}): FastifyInstance {
  const app = Fastify();
  applyAbuseControls(app, { ...baseConfig, ...overrides });
  app.get('/health', () => ({ status: 'ok' }));
  app.get('/v1/things', () => ({ ok: true }));
  app.get('/v1/analytics/definitions', () => ({ definitions: [] }));
  app.get('/v1/automations/catalog', () => ({ triggers: [] }));
  app.post('/v1/webhooks/:connectorKey/:connectionId', () => ({ accepted: true }));
  app.post('/v1/identity/organizations', () => ({ created: true }));
  app.post('/v1/identity/invitations/:invitationId/accept', () => ({ accepted: true }));
  return app;
}

void test('fixed-window limiter allows up to the limit then reports Retry-After', () => {
  let now = 1_000_000;
  const limiter = new FixedWindowRateLimiter(2, 60_000, () => now);
  assert.equal(limiter.check('k').allowed, true);
  assert.equal(limiter.check('k').allowed, true);
  const blocked = limiter.check('k');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);
  assert.equal(limiter.check('other').allowed, true);
  now += 60_000;
  assert.equal(limiter.check('k').allowed, true);
});

void test('route classification separates webhook and auth-adjacent buckets', () => {
  assert.deepEqual(classifyRoute('POST', '/v1/webhooks/development-api/conn-1', '1.2.3.4'), {
    bucket: 'webhook',
    key: 'webhook:conn-1:1.2.3.4',
  });
  assert.equal(classifyRoute('POST', '/v1/identity/organizations', '1.2.3.4').bucket, 'auth');
  assert.equal(
    classifyRoute('POST', '/v1/identity/invitations/abc/accept', '1.2.3.4').bucket,
    'auth',
  );
  assert.equal(classifyRoute('GET', '/v1/identity/organizations', '1.2.3.4').bucket, 'global');
  assert.equal(classifyRoute('GET', '/v1/webhooks/x/y', '1.2.3.4').bucket, 'global');
});

void test('correlation IDs are bounded and regenerated when malformed', () => {
  assert.equal(resolveCorrelationId('abc-123'), 'abc-123');
  assert.match(resolveCorrelationId('a'.repeat(129)), /^[0-9a-f-]{36}$/);
  assert.match(resolveCorrelationId('bad id with spaces'), /^[0-9a-f-]{36}$/);
  assert.match(resolveCorrelationId(undefined), /^[0-9a-f-]{36}$/);
});

void test('security headers are present and HSTS is production-only', async () => {
  const app = buildApp();
  const response = await app.inject({ method: 'GET', url: '/v1/things' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(String(response.headers['content-security-policy']), /default-src 'none'/);
  assert.match(String(response.headers['strict-transport-security']), /max-age=31536000/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(String(response.headers['x-correlation-id']), /^[0-9a-f-]{36}$/);
  await app.close();

  const devApp = buildApp({ APP_ENV: 'development' });
  const devResponse = await devApp.inject({ method: 'GET', url: '/v1/things' });
  assert.equal(devResponse.headers['strict-transport-security'], undefined);
  await devApp.close();
});

void test('CORS grants only allowlisted origins and denies other preflights', async () => {
  const app = buildApp();
  const allowed = await app.inject({
    method: 'GET',
    url: '/v1/things',
    headers: { origin: 'https://app.example.com' },
  });
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://app.example.com');

  const denied = await app.inject({
    method: 'GET',
    url: '/v1/things',
    headers: { origin: 'https://evil.example.com' },
  });
  assert.equal(denied.headers['access-control-allow-origin'], undefined);

  const preflight = await app.inject({
    method: 'OPTIONS',
    url: '/v1/things',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(preflight.statusCode, 204);
  assert.match(String(preflight.headers['access-control-allow-methods']), /POST/);

  const deniedPreflight = await app.inject({
    method: 'OPTIONS',
    url: '/v1/things',
    headers: {
      origin: 'https://evil.example.com',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(deniedPreflight.statusCode, 403);
  await app.close();
});

void test('webhook ingress is throttled per connection with 429 and Retry-After', async () => {
  const app = buildApp();
  const url = '/v1/webhooks/development-api/conn-1';
  assert.equal((await app.inject({ method: 'POST', url })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url })).statusCode, 200);
  const blocked = await app.inject({ method: 'POST', url });
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  // A different connection from the same IP has its own bucket.
  const other = await app.inject({
    method: 'POST',
    url: '/v1/webhooks/development-api/conn-2',
  });
  assert.equal(other.statusCode, 200);
  await app.close();
});

void test('org-create and invite-accept share the strict auth bucket', async () => {
  const app = buildApp();
  assert.equal(
    (await app.inject({ method: 'POST', url: '/v1/identity/organizations' })).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/v1/identity/invitations/abc/accept' })).statusCode,
    200,
  );
  const blocked = await app.inject({ method: 'POST', url: '/v1/identity/organizations' });
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  await app.close();
});

void test('global limit applies per IP and health is exempt', async () => {
  const app = buildApp({ RATE_LIMIT_GLOBAL_PER_MINUTE: 2 });
  assert.equal((await app.inject({ method: 'GET', url: '/v1/things' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/things' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/things' })).statusCode, 429);
  assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  await app.close();
});

void test('api-key requests get a per-key-prefix bucket, JWTs do not', () => {
  assert.equal(
    apiKeyRateLimitKey('Bearer prn_live_ab3defghjk_testsecretvalue', '1.2.3.4'),
    'api-key:prn_live_ab3defghjk:1.2.3.4',
  );
  assert.equal(apiKeyRateLimitKey('Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig', '1.2.3.4'), null);
  assert.equal(apiKeyRateLimitKey(undefined, '1.2.3.4'), null);
  assert.equal(apiKeyRateLimitKey('Bearer prn_live_short_x', '1.2.3.4'), null);
});

void test('static catalogs are privately cacheable, tenant data stays no-store', async () => {
  const app = buildApp();
  for (const url of ['/v1/analytics/definitions', '/v1/automations/catalog']) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.headers['cache-control'], 'private, max-age=300', url);
  }
  const tenantData = await app.inject({ method: 'GET', url: '/v1/things' });
  assert.equal(tenantData.headers['cache-control'], 'no-store');
  await app.close();
});
