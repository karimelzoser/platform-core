import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coerceTestValues } from './test-values';

const fields = [
  { name: 'event.ticketId', type: 'string' },
  { name: 'resource.score', type: 'number' },
  { name: 'resource.flag', type: 'boolean' },
];

void test('coerces typed test values and omits empties', () => {
  assert.deepEqual(
    coerceTestValues(fields, [
      ['event.ticketId', ' aaaa '],
      ['resource.score', '85'],
      ['resource.flag', 'true'],
      ['resource.priority', ''],
    ]),
    { 'event.ticketId': 'aaaa', 'resource.score': 85, 'resource.flag': true },
  );
});

void test('non-numeric number input passes through for a plain API error', () => {
  assert.deepEqual(coerceTestValues(fields, [['resource.score', 'high']]), {
    'resource.score': 'high',
  });
});
