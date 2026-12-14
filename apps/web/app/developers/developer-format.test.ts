import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deliveryStatusLabel,
  formatLatency,
  keyStateLabel,
  keyStateTone,
  subscriptionStatusLabel,
} from './developer-format';

void describe('developer format labels', () => {
  void it('labels key, subscription and delivery states in plain words, both locales', () => {
    assert.equal(keyStateLabel('en', 'active'), 'Active');
    assert.equal(keyStateLabel('ar', 'active'), 'نشط');
    assert.equal(keyStateLabel('en', 'revoked'), 'Revoked');
    assert.equal(keyStateTone('expired'), 'warning');
    assert.equal(subscriptionStatusLabel('ar', 'disabled'), 'معطّل');
    assert.equal(deliveryStatusLabel('en', 'pending'), 'Waiting to send');
    assert.equal(deliveryStatusLabel('ar', 'dead'), 'فشل نهائيًا');
    assert.equal(formatLatency('en', 120), '120 ms');
    assert.equal(formatLatency('ar', 120), '120 مللي ثانية');
    assert.equal(formatLatency('en', null), '—');
  });
});
