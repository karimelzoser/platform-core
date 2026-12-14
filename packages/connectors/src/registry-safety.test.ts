import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertConnectorRegistrySafeForEnvironment,
  ConnectorRegistry,
  developmentWhatsAppCloudApiConnector,
  isDevelopmentConnectorKey,
} from './index.js';

void test('development fixture keys are identified by prefix', () => {
  assert.equal(isDevelopmentConnectorKey('development-whatsapp-cloud-api'), true);
  assert.equal(isDevelopmentConnectorKey('whatsapp-cloud-api'), false);
});

void test('production registry assertion rejects any development fixture', () => {
  const registry = new ConnectorRegistry();
  registry.register(developmentWhatsAppCloudApiConnector);
  assert.throws(() => {
    assertConnectorRegistrySafeForEnvironment(registry.keys(), 'production');
  }, /development connector fixtures/);
});

void test('production registry assertion accepts an empty or real-only registry', () => {
  assert.doesNotThrow(() => {
    assertConnectorRegistrySafeForEnvironment([], 'production');
  });
  assert.doesNotThrow(() => {
    assertConnectorRegistrySafeForEnvironment(['whatsapp-cloud-api'], 'production');
  });
});

void test('non-production environments may register development fixtures', () => {
  assert.doesNotThrow(() => {
    assertConnectorRegistrySafeForEnvironment(['development-api'], 'development');
  });
  assert.doesNotThrow(() => {
    assertConnectorRegistrySafeForEnvironment(['development-api'], 'test');
  });
});
