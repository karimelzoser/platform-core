import assert from 'node:assert/strict';
import test from 'node:test';
import { healthLabel, healthTone, metadataSummary, statusTone, stuckTotal } from './admin-format';

void test('health labels stay honest: unknown is not green', () => {
  assert.equal(healthTone('ok'), 'success');
  assert.equal(healthTone('degraded'), 'warning');
  assert.equal(healthTone('unknown'), 'neutral');
  assert.equal(healthLabel('en', 'unknown'), 'Unknown');
  assert.equal(healthLabel('ar', 'ok'), 'يعمل');
});

void test('status tones and stuck total', () => {
  assert.equal(statusTone('CONNECTED'), 'success');
  assert.equal(statusTone('FAILED'), 'danger');
  assert.equal(statusTone('DISCONNECTED'), 'neutral');
  assert.equal(
    stuckTotal({
      openDeadLetters: 1,
      deadLetterProviderActions: 2,
      stuckProviderActions: 3,
      failedOutboxEvents: 4,
      stalePendingOutboxEvents: 5,
    }),
    15,
  );
});

void test('metadata summary is bounded and plain', () => {
  assert.equal(metadataSummary({}), '—');
  assert.equal(metadataSummary(null), '—');
  assert.equal(metadataSummary({ planKey: 'growth', count: 3 }), 'planKey: growth · count: 3');
  assert.ok(metadataSummary({ note: 'x'.repeat(400) }).length <= 161);
});
