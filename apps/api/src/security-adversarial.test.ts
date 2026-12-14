import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import {
  AI_OPERATORS,
  defaultTenantOperatorConfig,
  validateTenantOperatorConfig,
} from '@platform/ai-tools/operators';
import { CommandAuthorizer } from '@platform/authorization';
import {
  automationFieldValue,
  resolveAutomationInputs,
  validateAutomationDefinition,
} from '@platform/automation';
import {
  assertApprovalDecidable,
  commandRequestFingerprint,
  requestFingerprint,
  sanitizeForAudit,
} from '@platform/command-execution';
import { jsonDepthExceeds } from '@platform/contracts';
import { customerExportCsv, customerSearchPattern } from '@platform/crm';
import {
  assertResolvedAddressesPublic,
  generateApiKey,
  hashApiKeySecret,
  isPublicIpAddress,
  signWebhookPayload,
  validateApiKeyScopes,
  validateWebhookUrl,
  verifyWebhookSignature,
} from '@platform/developer';
import { localMediaPath, mediaBytesMatchContentType } from '@platform/media';
import { applyAbuseControls, FixedWindowRateLimiter } from './http-abuse-controls.js';
import { assertNotLastOwnerRemoval, assertPermissionsGrantable } from './identity.service.js';
import { assertPublicHttpsCallback } from './integration.service.js';
import { likePattern } from './list-query.js';
import { parseWebhookJson, WebhookIngressService } from './webhook-ingress.service.js';

/**
 * Adversarial evidence suite (queue item 19). Each test is an attack
 * attempt against the pure/policy layer that every route funnels through;
 * SQL/RLS-level proof lives in the integration lifecycle + RLS suites.
 * All secret-looking values below are obviously fake test fixtures.
 */

const TENANT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TENANT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/* Cross-tenant + privilege escalation ---------------------------------- */

void test('cross-tenant command resource is denied even with the permission', async () => {
  const authorizer = new CommandAuthorizer({
    decide: () =>
      Promise.resolve({
        allow: true,
        requires_approval: false,
        reason: 'authorized',
        policy_version: 'test',
      }),
  });
  const decision = await authorizer.authorize(
    { id: 'user-1', tenantId: TENANT_A, permissions: ['orders.cancel'], authenticated: true },
    {
      action: 'orders.cancel',
      permission: 'orders.cancel',
      risk: 'LOW',
      resource: { type: 'order', id: 'order-1', tenantId: TENANT_B },
      input: {},
    },
  );
  assert.deepEqual(decision, { kind: 'DENIED', reason: 'tenant_mismatch' });
});

void test('nobody can grant permissions they do not hold (role/member/invite)', () => {
  assert.throws(() => {
    assertPermissionsGrantable(
      ['organization.roles.manage'],
      ['organization.roles.manage', 'billing.manage'],
    );
  }, /cannot grant permissions you do not hold/);
  assert.doesNotThrow(() => {
    assertPermissionsGrantable(['a.read', 'b.read'], ['b.read', 'a.read']);
  });
});

void test('last active owner cannot be removed or stripped', () => {
  assert.throws(() => {
    assertNotLastOwnerRemoval({
      targetIsActiveOwner: true,
      activeOwnerCount: 1,
      retainsOwnerRole: false,
    });
  }, /last active owner/);
  assert.doesNotThrow(() => {
    assertNotLastOwnerRemoval({
      targetIsActiveOwner: true,
      activeOwnerCount: 2,
      retainsOwnerRole: false,
    });
  });
});

void test('approval decide: self-approve and missing underlying permission blocked', () => {
  const base = {
    permission: 'returns.refund.issue',
    risk: 'HIGH',
    requestedBy: 'user-1',
    status: 'REQUESTED',
    expiresAt: new Date(Date.now() + 60_000),
    now: new Date(),
  };
  assert.throws(() => {
    assertApprovalDecidable({
      ...base,
      permissions: ['policy.approvals.decide', 'returns.refund.issue'],
      actorKey: 'user-1',
    });
  }, /cannot be decided by its requester/);
  assert.throws(() => {
    assertApprovalDecidable({
      ...base,
      permissions: ['policy.approvals.decide'],
      actorKey: 'user-2',
    });
  }, /permission is required to decide/);
});

void test('API key scopes cannot widen beyond creator or carry non-grantable scopes', () => {
  const catalog = new Set(['crm.customers.read', 'crm.customers.write', 'policy.approvals.decide']);
  assert.throws(
    () =>
      validateApiKeyScopes({
        scopes: ['crm.customers.write'],
        catalog,
        creatorPermissions: ['crm.customers.read'],
      }),
    /do not hold it yourself/,
  );
  assert.throws(
    () =>
      validateApiKeyScopes({
        scopes: ['policy.approvals.decide'],
        catalog,
        creatorPermissions: ['policy.approvals.decide'],
      }),
    /can never be given to an API key/,
  );
});

void test('operator tenant config can only narrow, never widen', () => {
  const definition = AI_OPERATORS[0];
  assert.ok(definition);
  const widened = {
    ...defaultTenantOperatorConfig(definition),
    caps: { ...definition.caps, dailyRunCap: definition.caps.dailyRunCap + 1 },
    toolGrants: [{ toolId: 'not-a-real-tool', toolVersion: 1 }],
  };
  const errors = validateTenantOperatorConfig(definition, widened);
  assert.ok(errors.some((error) => error.includes('dailyRunCap')));
  assert.ok(errors.some((error) => error.includes('outside')));
});

void test('automation definition: unknown action/input and mass-assignment rejected', () => {
  const massAssigned = validateAutomationDefinition({
    trigger: { eventType: 'tickets.record.created' },
    tenantId: TENANT_B,
    actorId: 'admin',
    steps: [{ kind: 'wait', durationMinutes: 5 }],
  });
  assert.ok(massAssigned.errors.length > 0);
  const unknownAction = validateAutomationDefinition({
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'action', action: 'shell.exec', inputs: {} }],
  });
  assert.ok(unknownAction.errors.some((error) => error.includes('unknown action')));
});

void test('automation field access cannot reach the prototype chain', () => {
  const context = { event: { name: 'Ada' }, resource: {} };
  assert.equal(automationFieldValue(context, 'event.__proto__'), undefined);
  assert.equal(automationFieldValue(context, 'event.constructor'), undefined);
  const resolved = resolveAutomationInputs(
    {
      kind: 'action',
      action: 'x',
      inputs: { __proto__: { source: 'literal', value: 'polluted' } },
    } as never,
    context,
  );
  assert.equal(Object.getPrototypeOf(resolved), Object.prototype);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

/* Idempotency replay ---------------------------------------------------- */

void test('idempotency fingerprint binds actor, resource and action', () => {
  const base = {
    action: 'tickets.sla_policy.archive',
    resource: { type: 'ticket_sla_policy', id: 'policy-1' },
    actorId: 'actor-1',
    input: {},
  };
  assert.notEqual(
    commandRequestFingerprint(base),
    commandRequestFingerprint({ ...base, actorId: 'actor-2' }),
  );
  assert.notEqual(
    commandRequestFingerprint(base),
    commandRequestFingerprint({ ...base, resource: { type: 'ticket_sla_policy', id: 'p2' } }),
  );
});

/* Injection -------------------------------------------------------------- */

void test('search wildcards and SQL-ish input stay literal in LIKE patterns', () => {
  assert.equal(likePattern('%_\\'), '%\\%\\_\\\\%');
  assert.equal(
    customerSearchPattern("'; DROP TABLE customers; --"),
    "%'; DROP TABLE customers; --%",
  );
  assert.equal(customerSearchPattern('50%'), '%50\\%%');
});

void test('CSV export neutralizes formula injection incl. whitespace-prefixed', () => {
  const csv = customerExportCsv([
    {
      id: '1',
      displayName: '=2+5',
      firstName: '  @SUM(1+1)',
      lastName: '+cmd',
      companyName: '-2+3',
      preferredLanguage: null,
      timezone: null,
      contactPoints: 'a@example.com',
    } as never,
  ]);
  assert.ok(csv.includes(`"'=2+5"`));
  assert.ok(csv.includes(`"'  @SUM(1+1)"`));
  assert.ok(!csv.includes(',"='));
});

/* SSRF ------------------------------------------------------------------- */

void test('webhook URL SSRF variants are rejected', () => {
  const rejected = [
    'http://example.com/hook',
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[2002:7f00:1::]/hook',
    'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/hook',
    'https://192.168.1.1/hook',
    'https://localhost/hook',
    'https://metadata.google.internal/hook',
    'https://service.local/hook',
    'https://user:pass@example.com/hook',
    'https://example.com:22/hook',
    'https://2130706433/hook',
    'https://0x7f000001/hook',
  ];
  for (const url of rejected) {
    assert.throws(() => validateWebhookUrl(url), Error, url);
  }
  assert.equal(validateWebhookUrl('https://hooks.example.com/x').hostname, 'hooks.example.com');
  assert.equal(isPublicIpAddress('8.8.8.8'), true);
  assert.equal(isPublicIpAddress('100.64.0.1'), false);
  assert.throws(() => {
    assertResolvedAddressesPublic('hooks.example.com', ['8.8.8.8', '10.0.0.1']);
  });
});

void test('provider callback SSRF variants are rejected', () => {
  for (const url of [
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://intranet/hook',
    'https://app.local/hook',
    'https://x.localhost/hook',
    'https://127.0.0.1/hook',
    'http://hooks.example.com/hook',
  ]) {
    assert.throws(
      () => {
        assertPublicHttpsCallback(url);
      },
      Error,
      url,
    );
  }
  assert.doesNotThrow(() => {
    assertPublicHttpsCallback('https://hooks.example.com/x');
  });
});

/* Webhook forgery / replay ------------------------------------------------ */

void test('outbound webhook signature: forgery, tamper and replay window', () => {
  const secret = 'whsec_fake-test-secret';
  const body = '{"event":"tickets.record.created"}';
  const now = 1_800_000_000;
  const header = signWebhookPayload(secret, now, body);
  assert.equal(verifyWebhookSignature({ secret, header, body, nowSeconds: now }), true);
  assert.equal(
    verifyWebhookSignature({ secret: 'whsec_wrong', header, body, nowSeconds: now }),
    false,
  );
  assert.equal(
    verifyWebhookSignature({
      secret,
      header,
      body: '{"event":"billing.invoice.paid"}',
      nowSeconds: now,
    }),
    false,
  );
  // Replay outside the 5-minute tolerance, both directions.
  assert.equal(verifyWebhookSignature({ secret, header, body, nowSeconds: now + 301 }), false);
  assert.equal(verifyWebhookSignature({ secret, header, body, nowSeconds: now - 301 }), false);
  assert.equal(
    verifyWebhookSignature({ secret, header: 't=abc,v1=zz', body, nowSeconds: now }),
    false,
  );
});

void test('webhook ingress malformed connection id answers like unknown', async () => {
  const ingress = new WebhookIngressService(
    {
      get: () => {
        throw new Error('no connector');
      },
    } as never,
    {} as never,
  );
  const outcome = await ingress.ingest({
    connectorKey: 'whatsapp-cloud-api',
    connectionId: "'; DROP TABLE integrations.connections; --",
    headers: new Headers(),
    rawBody: Buffer.from('{}'),
    payload: {},
    correlationId: 'test',
  });
  assert.deepEqual(outcome, { kind: 'unknown_connection' });
  assert.equal(
    await ingress.verifyChallenge({
      connectorKey: 'whatsapp-cloud-api',
      connectionId: 'not-a-uuid',
      query: { 'hub.challenge': 'x' },
    }),
    null,
  );
});

/* Rate limiting / header spoofing ---------------------------------------- */

void test('X-Forwarded-For rotation does not bypass limits without TRUST_PROXY', async () => {
  const app = Fastify({ trustProxy: false });
  applyAbuseControls(app, {
    APP_ENV: 'production',
    CORS_ALLOWED_ORIGINS: [],
    RATE_LIMIT_GLOBAL_PER_MINUTE: 2,
    RATE_LIMIT_WEBHOOK_PER_MINUTE: 100,
    RATE_LIMIT_AUTH_PER_MINUTE: 100,
  });
  app.get('/v1/things', () => ({ ok: true }));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/things',
      headers: { 'x-forwarded-for': `203.0.113.${String(attempt + 1)}` },
    });
    assert.equal(response.statusCode, 200);
  }
  const blocked = await app.inject({
    method: 'GET',
    url: '/v1/things',
    headers: { 'x-forwarded-for': '203.0.113.99' },
  });
  assert.equal(blocked.statusCode, 429);
  await app.close();
});

void test('rate limiter memory stays bounded under key rotation', () => {
  const limiter = new FixedWindowRateLimiter(1, 60_000, () => 1_000_000);
  for (let index = 0; index < 60_000; index += 1) {
    limiter.check(`key-${String(index)}-${'x'.repeat(300)}`);
  }
  assert.ok(limiter.trackedKeys <= 50_000);
});

/* Secret leakage ---------------------------------------------------------- */

void test('audit sanitizer redacts credential keys and credential-shaped values', () => {
  const fakeKey = generateApiKey().key;
  const sanitized = sanitizeForAudit({
    apiKey: fakeKey,
    note: `customer pasted ${fakeKey} in chat`,
    callback: 'https://user:fake-password@hooks.example.com/x',
    nested: { signingSecret: 'whsec_fake', displayName: 'Ada', fieldKey: 'email' },
    authorName: 'Ada',
    shippingId: 'ship-1',
  }) as Record<string, unknown>;
  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes(fakeKey));
  assert.ok(!serialized.includes('fake-password'));
  assert.ok(!serialized.includes('whsec_fake'));
  assert.equal((sanitized['nested'] as Record<string, unknown>)['displayName'], 'Ada');
  assert.equal((sanitized['nested'] as Record<string, unknown>)['fieldKey'], 'email');
  assert.equal(sanitized['authorName'], 'Ada');
  assert.equal(sanitized['shippingId'], 'ship-1');
  // Hash helper sanity: stored hash never equals the secret.
  assert.notEqual(hashApiKeySecret('salt', 'secret'), 'secret');
});

/* Oversized / deep payloads ---------------------------------------------- */

void test('deeply nested payloads are bounded, not stack overflows', () => {
  let deep: Record<string, unknown> = { leaf: true };
  for (let index = 0; index < 500; index += 1) deep = { nested: deep };
  assert.equal(jsonDepthExceeds(deep), true);
  assert.throws(() => requestFingerprint(deep), /nested too deeply/);
  const sanitized = JSON.stringify(sanitizeForAudit(deep));
  assert.ok(sanitized.includes('TRUNCATED'));
  const definition = validateAutomationDefinition(deep);
  assert.ok(definition.errors.some((error) => error.includes('nested too deeply')));
  assert.throws(() => parseWebhookJson(Buffer.from('['.repeat(100_000))));
});

/* Path traversal / upload content ---------------------------------------- */

void test('media path traversal via tenant or storage key is rejected', () => {
  const reference = {
    tenantId: TENANT_A,
    storageKey: 'uploads/file.png',
    mediaType: 'IMAGE' as const,
    contentType: 'image/png',
    fileName: 'file.png',
    byteSize: 3,
  };
  assert.throws(() => localMediaPath('/srv/media', { ...reference, tenantId: '../../etc' }));
  assert.throws(() => localMediaPath('/srv/media', { ...reference, storageKey: '../secret' }));
  assert.throws(() => localMediaPath('/srv/media', { ...reference, storageKey: '/etc/passwd' }));
});

void test('media bytes must match claimed content type; script carriers rejected', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  assert.equal(mediaBytesMatchContentType('image/png', png), true);
  assert.equal(
    mediaBytesMatchContentType('image/png', new TextEncoder().encode('<svg onload=alert(1)>')),
    false,
  );
  assert.equal(mediaBytesMatchContentType('image/svg+xml', png), false);
  assert.equal(mediaBytesMatchContentType('text/html', png), false);
  assert.equal(
    mediaBytesMatchContentType('text/plain', new TextEncoder().encode('<script>alert(1)</script>')),
    false,
  );
});
