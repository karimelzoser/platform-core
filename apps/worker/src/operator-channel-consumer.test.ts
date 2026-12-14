import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventEnvelope } from '@platform/contracts';
import type { PlatformDatabase } from '@platform/database';
import { OperatorChannelIntake } from './operator-channel-consumer.js';

// Trigger dedupe itself is the (tenant_id, message_id, operator_id) unique
// constraint + ON CONFLICT DO NOTHING in handleEvent, exercised by
// tests/integration/ai-operators-rls.sql against live PostgreSQL (CI-owed).
// These tests pin the intake guards that run before any database access:
// only committed inbound-message events with well-formed ids can trigger.
const intake = new OperatorChannelIntake({} as PlatformDatabase);

function event(type: string, data: Record<string, unknown>): EventEnvelope {
  return {
    id: 'aaaaaaaa-0000-0000-0000-000000000901',
    type,
    version: 1,
    tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    occurredAt: '2026-12-14T00:00:00.000Z',
    source: 'messaging-webhook-worker',
    actor: { type: 'INTEGRATION' },
    resource: { type: 'messaging.message', id: 'aaaaaaaa-0000-0000-0000-000000000905' },
    data,
  };
}

void test('non-inbound events create no triggers and touch no database', async () => {
  assert.deepEqual(await intake.handleEvent(event('messaging.message.delivery_updated', {})), []);
  assert.deepEqual(await intake.handleEvent(event('commerce.order.created', {})), []);
});

void test('malformed inbound events create no triggers', async () => {
  assert.deepEqual(await intake.handleEvent(event('messaging.message.received', {})), []);
  assert.deepEqual(
    await intake.handleEvent(
      event('messaging.message.received', { conversationId: 'x', messageId: 'y' }),
    ),
    [],
  );
});
