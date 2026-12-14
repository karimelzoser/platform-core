import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommerceSyncCommand } from '@platform/connectors';
import {
  commerceSyncDataHash,
  deriveOrderSubtotalMinor,
  normalizeE164Phone,
} from './commerce-sync-applier.js';

/**
 * Unit tests for the applier's pure helpers. The SQL apply path
 * (claim/lease, store binding, upserts, RLS tenant isolation) needs a
 * real PostgreSQL and is covered by integration runs against migration
 * 0066, not by these synthetic unit tests.
 */

const productCommand: CommerceSyncCommand = {
  kind: 'commerce.sync_command',
  provider: 'shopify',
  command: 'product.upsert',
  externalId: 'prod-1',
  dedupeKey: 'shopify:product.upsert:prod-1:abc',
  data: {
    title: 'Shoes',
    status: 'ACTIVE',
    variants: [{ externalId: 'var-1', title: '42', priceMinor: 100000, currency: 'EGP' }],
  },
};

void test('data hash is stable for identical data and changes with data', () => {
  const hash = commerceSyncDataHash(productCommand);
  assert.match(hash, /^[0-9a-f]{64}$/u);
  assert.equal(commerceSyncDataHash({ ...productCommand }), hash);
  const changed: CommerceSyncCommand = {
    ...productCommand,
    data: { ...productCommand.data, title: 'Boots' },
  };
  assert.notEqual(commerceSyncDataHash(changed), hash);
});

void test('order subtotal derives from provider totals and never goes negative', () => {
  assert.equal(
    deriveOrderSubtotalMinor({
      totalMinor: 110000,
      discountMinor: 10000,
      taxMinor: 14000,
      shippingMinor: 6000,
    }),
    100000,
  );
  assert.equal(
    deriveOrderSubtotalMinor({
      totalMinor: 0,
      discountMinor: 0,
      taxMinor: 500,
      shippingMinor: 500,
    }),
    0,
  );
});

void test('phone normalization accepts E.164 only', () => {
  assert.equal(normalizeE164Phone('+20 101-234-5678'), '+201012345678');
  assert.equal(normalizeE164Phone('01012345678'), undefined);
  assert.equal(normalizeE164Phone(undefined), undefined);
  assert.equal(normalizeE164Phone('not-a-phone'), undefined);
});
