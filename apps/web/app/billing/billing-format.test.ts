import assert from 'node:assert/strict';
import test from 'node:test';
import { enumLabel } from '../i18n/enums';
import { policyLabel, quotaBarPercent } from './billing-format';

void test('status labels are plain words in both languages', () => {
  assert.equal(enumLabel('en', 'subscriptionStatus', 'past_due'), 'Past due');
  assert.equal(enumLabel('en', 'invoiceStatus', 'void'), 'Void');
  assert.equal(enumLabel('ar', 'subscriptionStatus', 'past_due'), 'متأخر');
  assert.equal(enumLabel('ar', 'invoiceStatus', 'paid'), 'مدفوعة');
});

void test('policy label explains hard stop vs charged overage', () => {
  assert.equal(policyLabel('en', 'hard_stop', 5, 'USD'), 'Stops at the limit');
  assert.match(policyLabel('en', 'allow_overage', 5, 'USD'), /each/u);
  assert.match(policyLabel('ar', 'hard_stop', 5, 'USD'), /يتوقف/u);
});

void test('quota bar percent clamps to the track', () => {
  assert.equal(quotaBarPercent(130), 100);
  assert.equal(quotaBarPercent(-5), 0);
  assert.equal(quotaBarPercent(null), 0);
  assert.equal(quotaBarPercent(42.5), 42.5);
});
