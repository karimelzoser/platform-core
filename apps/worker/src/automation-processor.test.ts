import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventEnvelope } from '@platform/contracts';
import type { PlatformDatabase } from '@platform/database';
import { AutomationProcessor } from './automation-processor.js';

// Run-creation idempotency itself is the runs unique constraint
// (tenant_id, automation_id, version_id, trigger_event_id) + ON CONFLICT DO
// NOTHING in handleEvent; proving it needs a live PostgreSQL (CI-owed).
// These tests pin the intake guards that run before any database access.
const processor = new AutomationProcessor(
  {} as PlatformDatabase,
  'test-worker',
  'http://127.0.0.1:8181',
);

function event(type: string): EventEnvelope {
  return {
    id: 'aaaaaaaa-0000-0000-0000-000000000901',
    type,
    version: 1,
    tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    occurredAt: '2026-12-14T00:00:00.000Z',
    source: 'platform',
    actor: { type: 'USER' },
    resource: { type: 'ticket', id: 'aaaaaaaa-0000-0000-0000-000000000902' },
    data: {},
  };
}

void test('non-trigger events create no runs and touch no database', async () => {
  assert.deepEqual(await processor.handleEvent(event('automation.run.completed')), []);
  assert.deepEqual(await processor.handleEvent(event('identity.profile.updated')), []);
});
