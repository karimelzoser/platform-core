import assert from 'node:assert/strict';
import test from 'node:test';
import { isDevelopmentConnectorKey } from '@platform/connectors';
import { loadApiConfig } from './config.js';
import { createRuntimeConnectorRegistry } from './connector-registry.js';

const baseEnvironment = {
  DATABASE_URL: 'postgres://platform_app@localhost:5432/platform',
  OPA_URL: 'http://127.0.0.1:8181',
  KEYCLOAK_ISSUER: 'http://localhost:8080/realms/platform',
  KEYCLOAK_JWKS_URL: 'http://localhost:8080/realms/platform/protocol/openid-connect/certs',
  KEYCLOAK_CLIENT_ID: 'platform-web',
};

void test('APP_ENV is required and has no development default', () => {
  assert.throws(() => loadApiConfig({ ...baseEnvironment }), /APP_ENV/);
  assert.throws(() => loadApiConfig({ ...baseEnvironment, APP_ENV: 'staging' }), /APP_ENV/);
});

void test('production refuses development connector fixtures at config load', () => {
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: 'true',
      }),
    /never be enabled when APP_ENV=production/,
  );
});

void test('production refuses the fake embedder at config load', () => {
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        ENABLE_FAKE_EMBEDDER: 'true',
      }),
    /fake embedder is a deterministic test fixture/,
  );
  const development = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'development',
    ENABLE_FAKE_EMBEDDER: 'true',
  });
  assert.equal(development.ENABLE_FAKE_EMBEDDER, true);
});

void test('production refuses the fake operator provider at config load', () => {
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        ENABLE_FAKE_OPERATOR_PROVIDER: 'true',
      }),
    /fake operator provider is a deterministic test fixture/,
  );
  const development = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'development',
    ENABLE_FAKE_OPERATOR_PROVIDER: 'true',
  });
  assert.equal(development.ENABLE_FAKE_OPERATOR_PROVIDER, true);
  assert.equal(development.AI_GATEWAY_URL, undefined);
});

void test('development may explicitly enable connector fixtures', () => {
  const config = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'development',
    ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: 'true',
  });
  assert.equal(config.APP_ENV, 'development');
  assert.equal(config.ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES, true);
});

void test('production registry contains zero development connectors', () => {
  const config = loadApiConfig({ ...baseEnvironment, APP_ENV: 'production' });
  const registry = createRuntimeConnectorRegistry(config);
  assert.deepEqual(registry.keys().filter(isDevelopmentConnectorKey), []);
});

void test('development registry with fixtures enabled contains only development connectors', () => {
  const config = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'development',
    ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: 'true',
  });
  const keys = createRuntimeConnectorRegistry(config).keys();
  assert.ok(keys.length > 0);
  assert.ok(keys.every(isDevelopmentConnectorKey));
});

void test('CORS allowlist defaults to deny-all and parses explicit origins', () => {
  const denied = loadApiConfig({ ...baseEnvironment, APP_ENV: 'production' });
  assert.deepEqual(denied.CORS_ALLOWED_ORIGINS, []);
  const allowed = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com:8443',
  });
  assert.deepEqual(allowed.CORS_ALLOWED_ORIGINS, [
    'https://app.example.com',
    'https://admin.example.com:8443',
  ]);
});

void test('CORS allowlist rejects paths, wildcards, and non-http origins', () => {
  for (const value of ['https://app.example.com/path', '*', 'ftp://app.example.com', 'not-a-url']) {
    assert.throws(
      () =>
        loadApiConfig({ ...baseEnvironment, APP_ENV: 'production', CORS_ALLOWED_ORIGINS: value }),
      /CORS/,
    );
  }
});

void test('rate limit and trust-proxy defaults are conservative', () => {
  const config = loadApiConfig({ ...baseEnvironment, APP_ENV: 'production' });
  assert.equal(config.TRUST_PROXY, false);
  assert.ok(config.RATE_LIMIT_AUTH_PER_MINUTE < config.RATE_LIMIT_WEBHOOK_PER_MINUTE);
  assert.ok(config.RATE_LIMIT_WEBHOOK_PER_MINUTE < config.RATE_LIMIT_GLOBAL_PER_MINUTE);
});

void test('production registers real adapters only when configured', () => {
  const unconfigured = loadApiConfig({ ...baseEnvironment, APP_ENV: 'production' });
  assert.deepEqual(createRuntimeConnectorRegistry(unconfigured).keys(), []);
  const configured = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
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
  const instagramOnly = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
    ENABLE_INSTAGRAM_MESSAGING_CONNECTOR: 'true',
  });
  assert.deepEqual(createRuntimeConnectorRegistry(instagramOnly).keys(), ['instagram-messaging']);
});

void test('production rejects public plaintext OPA/Keycloak/CORS endpoints', () => {
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        OPA_URL: 'http://opa.example.com:8181',
      }),
    /OPA_URL must use HTTPS/,
  );
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        KEYCLOAK_JWKS_URL: 'http://auth.example.com/certs',
      }),
    /KEYCLOAK_JWKS_URL must use HTTPS/,
  );
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'http://app.example.com',
      }),
    /CORS origins must use HTTPS/,
  );
  // Internal container endpoints over HTTP remain valid in production.
  const internal = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
    OPA_URL: 'http://opa:8181',
    KEYCLOAK_JWKS_URL: 'http://keycloak:8080/realms/platform/protocol/openid-connect/certs',
    KEYCLOAK_ISSUER: 'https://auth.example.com/realms/platform',
  });
  assert.equal(internal.OPA_URL, 'http://opa:8181');
});

void test('observability env is validated (log level, metrics token)', () => {
  const config = loadApiConfig({
    ...baseEnvironment,
    APP_ENV: 'production',
    LOG_LEVEL: 'warn',
    METRICS_TOKEN: 'a-long-enough-metrics-token',
    NATS_URL: 'nats://nats:4222',
    TEMPORAL_ADDRESS: 'temporal:7233',
  });
  assert.equal(config.LOG_LEVEL, 'warn');
  assert.equal(config.METRICS_TOKEN, 'a-long-enough-metrics-token');
  assert.throws(
    () => loadApiConfig({ ...baseEnvironment, APP_ENV: 'production', LOG_LEVEL: 'verbose' }),
    /LOG_LEVEL/u,
  );
  assert.throws(
    () => loadApiConfig({ ...baseEnvironment, APP_ENV: 'production', METRICS_TOKEN: 'short' }),
    /METRICS_TOKEN/u,
  );
  assert.equal(loadApiConfig({ ...baseEnvironment, APP_ENV: 'development' }).LOG_LEVEL, 'info');
});

void test('DATABASE_POOL_MAX defaults to the previous pool of 10 and is bounded', () => {
  assert.equal(loadApiConfig({ ...baseEnvironment, APP_ENV: 'development' }).DATABASE_POOL_MAX, 10);
  assert.equal(
    loadApiConfig({ ...baseEnvironment, APP_ENV: 'development', DATABASE_POOL_MAX: '25' })
      .DATABASE_POOL_MAX,
    25,
  );
  assert.throws(
    () => loadApiConfig({ ...baseEnvironment, APP_ENV: 'development', DATABASE_POOL_MAX: '0' }),
    /DATABASE_POOL_MAX/u,
  );
  assert.throws(
    () => loadApiConfig({ ...baseEnvironment, APP_ENV: 'development', DATABASE_POOL_MAX: '500' }),
    /DATABASE_POOL_MAX/u,
  );
});

void test('email connector flag requires the operator provider origin', () => {
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        ENABLE_EMAIL_CONNECTOR: 'true',
      }),
    /EMAIL_PROVIDER_API_BASE_URL is required/,
  );
  assert.throws(
    () =>
      loadApiConfig({
        ...baseEnvironment,
        APP_ENV: 'production',
        ENABLE_EMAIL_CONNECTOR: 'true',
        EMAIL_PROVIDER_API_BASE_URL: 'http://api.email-provider.example',
      }),
    /must use HTTPS/,
  );
});
