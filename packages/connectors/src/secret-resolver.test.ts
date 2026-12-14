import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import {
  BackendSecretResolver,
  createEnvSecretResolver,
  EnvSecretBackend,
  isSecretReference,
  parseSecretReference,
  SecretResolutionError,
} from './secret-resolver.js';

const environment = {
  PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN: 'current-token-value',
  PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN__V1: 'old-token-value',
  PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN__V2: 'rotated-token-value',
  PLATFORM_SECRET_EMPTY: '',
};

void test('typed references parse into backend, name and optional version', () => {
  assert.deepEqual(parseSecretReference('secret://env/whatsapp/tenant-a/access-token'), {
    backend: 'env',
    name: 'whatsapp/tenant-a/access-token',
    version: undefined,
    reference: 'secret://env/whatsapp/tenant-a/access-token',
  });
  assert.equal(
    parseSecretReference('secret://env/whatsapp/tenant-a/access-token@v2').version,
    'v2',
  );
  assert.equal(isSecretReference('secret://vault/prod/whatsapp/token@2026-12'), true);
});

void test('raw secret values and fixture references are not valid secret references', () => {
  for (const value of [
    'EAABwzLixnjYBObearer-token-looking-value',
    'development://whatsapp-cloud-api/tenant-a',
    'secret://env/',
    'secret://env/../etc/passwd',
    'secret://env/name with spaces',
    'https://example.com/token',
    '',
  ]) {
    assert.equal(isSecretReference(value), false, value);
    assert.throws(
      () => parseSecretReference(value),
      (error: unknown) =>
        error instanceof SecretResolutionError && error.code === 'INVALID_REFERENCE',
    );
  }
});

void test('env backend maps names and versions deterministically', () => {
  assert.equal(
    EnvSecretBackend.environmentVariableName('whatsapp/tenant-a/access-token', undefined),
    'PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN',
  );
  assert.equal(
    EnvSecretBackend.environmentVariableName('whatsapp/tenant-a/access-token', 'v2'),
    'PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN__V2',
  );
});

void test('resolver returns the current value for an unversioned reference', async () => {
  const resolver = createEnvSecretResolver(environment);
  const secret = await resolver.resolve('secret://env/whatsapp/tenant-a/access-token');
  assert.equal(secret.reveal(), 'current-token-value');
});

void test('rotation: versioned references resolve their exact version', async () => {
  const resolver = createEnvSecretResolver(environment);
  assert.equal(
    (await resolver.resolve('secret://env/whatsapp/tenant-a/access-token@v1')).reveal(),
    'old-token-value',
  );
  assert.equal(
    (await resolver.resolve('secret://env/whatsapp/tenant-a/access-token@v2')).reveal(),
    'rotated-token-value',
  );
});

void test('missing or empty secrets fail closed with a value-free error', async () => {
  const resolver = createEnvSecretResolver(environment);
  for (const reference of [
    'secret://env/whatsapp/tenant-a/access-token@v3',
    'secret://env/does/not-exist',
    'secret://env/empty',
  ]) {
    await assert.rejects(resolver.resolve(reference), (error: unknown) => {
      assert.ok(error instanceof SecretResolutionError);
      assert.equal(error.code, 'SECRET_NOT_FOUND');
      assert.ok(!error.message.includes('tenant-a'));
      return true;
    });
  }
});

void test('unconfigured external backend fails closed instead of falling back', async () => {
  const resolver = new BackendSecretResolver([new EnvSecretBackend(environment)]);
  await assert.rejects(
    resolver.resolve('secret://vault/whatsapp/tenant-a/access-token'),
    (error: unknown) =>
      error instanceof SecretResolutionError && error.code === 'SECRET_BACKEND_UNAVAILABLE',
  );
});

void test('resolved secrets redact themselves from strings, JSON and inspection', async () => {
  const resolver = createEnvSecretResolver(environment);
  const secret = await resolver.resolve('secret://env/whatsapp/tenant-a/access-token@v2');
  for (const rendered of [
    String(secret),
    secret.toString(),
    JSON.stringify(secret),
    JSON.stringify({ secret }),
    inspect(secret),
    inspect({ nested: [secret] }),
  ]) {
    assert.ok(!rendered.includes('rotated-token-value'), rendered);
    assert.ok(rendered.includes('[redacted secret]'), rendered);
  }
});
