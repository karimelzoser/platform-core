import assert from 'node:assert/strict';
import test from 'node:test';
import { isDevelopmentConnectorKey } from '@platform/connectors';
import { loadWorkerConfig } from './config.js';
import { createRuntimeConnectorRegistry } from './connector-registry.js';

const baseEnvironment = {
  DATABASE_URL: 'postgres://platform_app@localhost:5432/platform',
  NATS_URL: 'nats://localhost:4222',
};

void test('APP_ENV is required and has no development default', () => {
  assert.throws(() => loadWorkerConfig({ ...baseEnvironment }), /APP_ENV/);
});

void test('production refuses development connector fixtures at config load', () => {
  assert.throws(
    () =>
      loadWorkerConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        TEMPORAL_ADDRESS: 'temporal:7233',
        ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: 'true',
      }),
    /never be enabled when APP_ENV=production/,
  );
});

void test('production requires TEMPORAL_ADDRESS', () => {
  assert.throws(
    () => loadWorkerConfig({ ...baseEnvironment, APP_ENV: 'production' }),
    /TEMPORAL_ADDRESS/,
  );
});

void test('production registry contains zero development connectors', () => {
  const config = loadWorkerConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
    TEMPORAL_ADDRESS: 'temporal:7233',
  });
  const registry = createRuntimeConnectorRegistry(config);
  assert.deepEqual(registry.keys().filter(isDevelopmentConnectorKey), []);
});

void test('development registry with fixtures enabled contains only development connectors', () => {
  const config = loadWorkerConfig({
    ...baseEnvironment,
    APP_ENV: 'development',
    ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: 'true',
  });
  const keys = createRuntimeConnectorRegistry(config).keys();
  assert.ok(keys.length > 0);
  assert.ok(keys.every(isDevelopmentConnectorKey));
});

void test('worker health port is validated', () => {
  assert.throws(
    () => loadWorkerConfig({ ...baseEnvironment, APP_ENV: 'development', WORKER_HEALTH_PORT: '0' }),
    /WORKER_HEALTH_PORT/,
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        ...baseEnvironment,
        APP_ENV: 'development',
        WORKER_HEALTH_PORT: 'not-a-port',
      }),
    /WORKER_HEALTH_PORT/,
  );
});

void test('production registers real adapters only when configured', () => {
  const base = { ...baseEnvironment, APP_ENV: 'production', TEMPORAL_ADDRESS: 'temporal:7233' };
  assert.deepEqual(createRuntimeConnectorRegistry(loadWorkerConfig(base)).keys(), []);
  const configured = loadWorkerConfig({
    ...base,
    ENABLE_WHATSAPP_CLOUD_API_CONNECTOR: 'true',
    ENABLE_INSTAGRAM_MESSAGING_CONNECTOR: 'true',
    ENABLE_MESSENGER_PLATFORM_CONNECTOR: 'true',
    ENABLE_EMAIL_CONNECTOR: 'true',
    EMAIL_PROVIDER_API_BASE_URL: 'https://api.email-provider.example',
    ENABLE_WEB_CHAT_CONNECTOR: 'true',
    ENABLE_GENERIC_API_CONNECTOR: 'true',
    ENABLE_SHOPIFY_CONNECTOR: 'true',
    ENABLE_WOOCOMMERCE_CONNECTOR: 'true',
    ENABLE_CARRIER_CONNECTOR: 'true',
    CARRIER_PROVIDER_API_BASE_URL: 'https://api.carrier-provider.example',
    ENABLE_PAYMENT_CONNECTOR: 'true',
    PAYMENT_PROVIDER_API_BASE_URL: 'https://api.payment-provider.example',
  });
  const keys = createRuntimeConnectorRegistry(configured).keys();
  assert.deepEqual(keys, [
    'api',
    'email',
    'generic-carrier',
    'generic-payment',
    'instagram-messaging',
    'messenger-platform',
    'shopify-public-app',
    'web-chat',
    'whatsapp-cloud-api',
    'woocommerce',
  ]);
  assert.deepEqual(keys.filter(isDevelopmentConnectorKey), []);
  const messengerOnly = loadWorkerConfig({
    ...base,
    ENABLE_MESSENGER_PLATFORM_CONNECTOR: 'true',
  });
  assert.deepEqual(createRuntimeConnectorRegistry(messengerOnly).keys(), ['messenger-platform']);
});

void test('production rejects public plaintext OPA endpoint, allows internal', () => {
  const base = { ...baseEnvironment, APP_ENV: 'production', TEMPORAL_ADDRESS: 'temporal:7233' };
  assert.throws(
    () => loadWorkerConfig({ ...base, OPA_URL: 'http://opa.example.com:8181' }),
    /OPA_URL must use HTTPS/,
  );
  assert.equal(
    loadWorkerConfig({ ...base, OPA_URL: 'http://opa:8181' }).OPA_URL,
    'http://opa:8181',
  );
});

void test('email connector flag requires the operator provider origin', () => {
  assert.throws(
    () =>
      loadWorkerConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        TEMPORAL_ADDRESS: 'temporal:7233',
        ENABLE_EMAIL_CONNECTOR: 'true',
      }),
    /EMAIL_PROVIDER_API_BASE_URL is required/,
  );
});
