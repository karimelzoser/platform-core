import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DeveloperError,
  apiKeyState,
  assertResolvedAddressesPublic,
  buildDeveloperOpenApi,
  deriveWebhookSecret,
  generateApiKey,
  hashApiKeySecret,
  isPublicIpAddress,
  parseApiKey,
  shouldDisableSubscription,
  signWebhookPayload,
  validateApiKeyExpiry,
  validateApiKeyScopes,
  validateWebhookEventTypes,
  validateWebhookUrl,
  verifyApiKeySecret,
  verifyWebhookSignature,
  webhookDeliveryOutcome,
  webhookRetryDelaySeconds,
} from './core.js';

const CATALOG = new Set([
  'crm.customers.read',
  'crm.customers.write',
  'tickets.read',
  'developer.api_keys.manage',
  'policy.approvals.decide',
]);

void describe('api key generation and verification', () => {
  void it('generates a parseable key whose secret verifies against the salted hash', () => {
    const generated = generateApiKey();
    const parsed = parseApiKey(generated.key);
    assert.ok(parsed);
    assert.equal(parsed.prefix, generated.prefix);
    assert.ok(generated.prefix.startsWith('prn_live_'));
    assert.equal(verifyApiKeySecret(generated.salt, generated.hash, parsed.secret), true);
    // The stored hash never equals or contains the secret.
    assert.notEqual(generated.hash, parsed.secret);
    assert.equal(generated.hash.includes(parsed.secret), false);
  });

  void it('rejects a wrong secret, wrong salt and malformed keys', () => {
    const generated = generateApiKey();
    const parsed = parseApiKey(generated.key);
    assert.ok(parsed);
    assert.equal(
      verifyApiKeySecret(generated.salt, generated.hash, 'wrong-secret-value-0000000000'),
      false,
    );
    assert.equal(verifyApiKeySecret('00'.repeat(16), generated.hash, parsed.secret), false);
    assert.equal(verifyApiKeySecret(generated.salt, 'abcd', parsed.secret), false);
    assert.equal(parseApiKey('not-a-key'), null);
    assert.equal(parseApiKey('prn_live_short_x'), null);
    assert.equal(parseApiKey(`prn_live_${'a'.repeat(10)}_short`), null);
    assert.equal(parseApiKey(''), null);
  });

  void it('hash is salted: same secret, different salts, different hashes', () => {
    assert.notEqual(
      hashApiKeySecret('salt-a', 'test-secret'),
      hashApiKeySecret('salt-b', 'test-secret'),
    );
  });

  void it('reports revoked and expired states', () => {
    const now = new Date('2026-12-14T00:00:00Z');
    assert.equal(apiKeyState({ revokedAt: null, expiresAt: null }, now), 'active');
    assert.equal(
      apiKeyState({ revokedAt: '2026-12-01T00:00:00Z', expiresAt: null }, now),
      'revoked',
    );
    assert.equal(
      apiKeyState({ revokedAt: null, expiresAt: '2026-12-13T00:00:00Z' }, now),
      'expired',
    );
    assert.equal(
      apiKeyState({ revokedAt: null, expiresAt: '2027-01-01T00:00:00Z' }, now),
      'active',
    );
  });
});

void describe('scope validation', () => {
  void it('accepts a subset of catalog permissions the creator holds', () => {
    assert.deepEqual(
      validateApiKeyScopes({
        scopes: ['tickets.read', 'crm.customers.read', 'tickets.read'],
        catalog: CATALOG,
        creatorPermissions: ['crm.customers.read', 'tickets.read', 'crm.customers.write'],
      }),
      ['crm.customers.read', 'tickets.read'],
    );
  });

  void it('rejects widening beyond the creator, unknown and non-grantable scopes', () => {
    const base = { catalog: CATALOG, creatorPermissions: ['crm.customers.read'] };
    assert.throws(
      () => validateApiKeyScopes({ ...base, scopes: ['crm.customers.write'] }),
      DeveloperError,
    );
    assert.throws(() => validateApiKeyScopes({ ...base, scopes: ['nope.nope'] }), DeveloperError);
    assert.throws(
      () =>
        validateApiKeyScopes({
          catalog: CATALOG,
          creatorPermissions: ['developer.api_keys.manage', 'policy.approvals.decide'],
          scopes: ['developer.api_keys.manage'],
        }),
      DeveloperError,
    );
    assert.throws(
      () =>
        validateApiKeyScopes({
          catalog: CATALOG,
          creatorPermissions: ['policy.approvals.decide'],
          scopes: ['policy.approvals.decide'],
        }),
      DeveloperError,
    );
    assert.throws(() => validateApiKeyScopes({ ...base, scopes: [] }), DeveloperError);
  });

  void it('validates expiry bounds', () => {
    const now = new Date('2026-12-14T00:00:00Z');
    assert.equal(validateApiKeyExpiry(null, now), null);
    assert.equal(validateApiKeyExpiry('2027-06-01T00:00:00Z', now), '2027-06-01T00:00:00.000Z');
    assert.throws(() => validateApiKeyExpiry('2026-01-01T00:00:00Z', now), DeveloperError);
    assert.throws(() => validateApiKeyExpiry('2030-01-01T00:00:00Z', now), DeveloperError);
    assert.throws(() => validateApiKeyExpiry('not-a-date', now), DeveloperError);
  });
});

void describe('webhook event allowlist', () => {
  void it('accepts allowlisted events and rejects others', () => {
    assert.deepEqual(validateWebhookEventTypes(['tickets.record.created']), [
      'tickets.record.created',
    ]);
    assert.throws(() => validateWebhookEventTypes(['platform.internal.secret']), DeveloperError);
    assert.throws(() => validateWebhookEventTypes([]), DeveloperError);
  });
});

void describe('SSRF URL guard', () => {
  void it('accepts public https URLs', () => {
    assert.equal(
      validateWebhookUrl('https://hooks.example.com/inbound').hostname,
      'hooks.example.com',
    );
    assert.equal(validateWebhookUrl('https://8.8.8.8/hook').isIpLiteral, true);
    assert.equal(validateWebhookUrl('https://[2606:4700:4700::1111]/hook').isIpLiteral, true);
    assert.equal(validateWebhookUrl('https://example.com:8443/hook').hostname, 'example.com');
  });

  void it('rejects non-https, credentials, fragments and odd ports', () => {
    for (const url of [
      'http://example.com/hook',
      'https://user:pass@example.com/hook',
      'https://example.com/hook#frag',
      'https://example.com:22/hook',
      'https://example.com:8080/hook',
      'not a url',
    ]) {
      assert.throws(() => validateWebhookUrl(url), DeveloperError, url);
    }
  });

  void it('rejects loopback, private, metadata and internal hosts', () => {
    for (const url of [
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/hook',
      'https://[::1]/hook',
      'https://[fd00:ec2::254]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://service.internal/hook',
      'https://printer.local/hook',
      'https://intranet/hook',
    ]) {
      assert.throws(() => validateWebhookUrl(url), DeveloperError, url);
    }
  });

  void it('classifies addresses', () => {
    assert.equal(isPublicIpAddress('8.8.8.8'), true);
    assert.equal(isPublicIpAddress('1.1.1.1'), true);
    assert.equal(isPublicIpAddress('2606:4700:4700::1111'), true);
    assert.equal(isPublicIpAddress('::ffff:8.8.8.8'), true);
    for (const address of [
      '0.0.0.0',
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '192.0.2.1',
      '198.51.100.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      'not-an-ip',
    ]) {
      assert.equal(isPublicIpAddress(address), false, address);
    }
  });

  void it('refuses DNS answers containing any non-public address', () => {
    assert.doesNotThrow(() => {
      assertResolvedAddressesPublic('example.com', ['93.184.216.34']);
    });
    assert.throws(() => {
      assertResolvedAddressesPublic('example.com', ['93.184.216.34', '10.0.0.1']);
    }, DeveloperError);
    assert.throws(() => {
      assertResolvedAddressesPublic('example.com', []);
    }, DeveloperError);
  });
});

void describe('webhook signing', () => {
  const secret = deriveWebhookSecret({
    masterSecret: 'test-master-secret-not-real',
    tenantId: 'tenant-a',
    subscriptionId: 'sub-1',
    salt: 'aa'.repeat(16),
  });

  void it('derives distinct secrets per tenant, subscription and salt', () => {
    assert.ok(secret.startsWith('whsec_'));
    assert.notEqual(
      secret,
      deriveWebhookSecret({
        masterSecret: 'test-master-secret-not-real',
        tenantId: 'tenant-b',
        subscriptionId: 'sub-1',
        salt: 'aa'.repeat(16),
      }),
    );
    assert.notEqual(
      secret,
      deriveWebhookSecret({
        masterSecret: 'test-master-secret-not-real',
        tenantId: 'tenant-a',
        subscriptionId: 'sub-1',
        salt: 'bb'.repeat(16),
      }),
    );
  });

  void it('signs and verifies, rejecting tampering and stale timestamps', () => {
    const body = '{"type":"tickets.record.created"}';
    const header = signWebhookPayload(secret, 1_700_000_000, body);
    assert.equal(verifyWebhookSignature({ secret, header, body, nowSeconds: 1_700_000_100 }), true);
    assert.equal(
      verifyWebhookSignature({ secret, header, body: `${body} `, nowSeconds: 1_700_000_100 }),
      false,
    );
    assert.equal(
      verifyWebhookSignature({ secret: 'whsec_wrong', header, body, nowSeconds: 1_700_000_100 }),
      false,
    );
    assert.equal(
      verifyWebhookSignature({ secret, header, body, nowSeconds: 1_700_001_000 }),
      false,
    );
    assert.equal(
      verifyWebhookSignature({ secret, header: 'garbage', body, nowSeconds: 1_700_000_100 }),
      false,
    );
  });
});

void describe('delivery retry and disable policy', () => {
  void it('classifies outcomes', () => {
    assert.equal(webhookDeliveryOutcome({ statusCode: 200, attempt: 1 }), 'delivered');
    assert.equal(webhookDeliveryOutcome({ statusCode: 204, attempt: 3 }), 'delivered');
    assert.equal(webhookDeliveryOutcome({ statusCode: 500, attempt: 1 }), 'retry');
    assert.equal(webhookDeliveryOutcome({ statusCode: null, attempt: 1 }), 'retry');
    assert.equal(webhookDeliveryOutcome({ statusCode: 429, attempt: 1 }), 'retry');
    assert.equal(webhookDeliveryOutcome({ statusCode: 404, attempt: 1 }), 'dead');
    assert.equal(webhookDeliveryOutcome({ statusCode: 302, attempt: 1 }), 'dead');
    assert.equal(webhookDeliveryOutcome({ statusCode: 500, attempt: 8 }), 'dead');
  });

  void it('backs off with a bounded schedule', () => {
    assert.equal(webhookRetryDelaySeconds(1), 60);
    assert.ok(webhookRetryDelaySeconds(2) > webhookRetryDelaySeconds(1));
    assert.equal(webhookRetryDelaySeconds(99), 43200);
  });

  void it('disables after repeated consecutive failures', () => {
    assert.equal(shouldDisableSubscription(9), false);
    assert.equal(shouldDisableSubscription(10), true);
  });
});

void describe('openapi catalog', () => {
  void it('builds a document covering every catalogued endpoint', () => {
    const document = buildDeveloperOpenApi() as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    assert.equal(document.openapi, '3.1.0');
    assert.ok(document.paths['/v1/developer/api-keys']?.post);
    assert.ok(document.paths['/v1/developer/webhooks/{subscriptionId}/deliveries']?.get);
  });
});
