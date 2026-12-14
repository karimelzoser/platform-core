import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandExecutor, TenantRequestContext } from '@platform/command-execution';
import type { PlatformDatabase } from '@platform/database';
import { AutomationsService } from './automations.service.js';

const service = new AutomationsService({} as PlatformDatabase, {} as CommandExecutor);

const context: TenantRequestContext = {
  tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  actorId: 'aaaaaaaa-0000-0000-0000-000000000901',
  subject: 'test-user',
  requestId: 'test-request',
  correlationId: 'test-correlation',
  actorType: 'USER',
  permissions: ['automation.workflows.create'],
};

void test('catalog exposes only canonical triggers and allowlisted actions', () => {
  const catalog = service.catalog();
  assert.ok(catalog.triggers.some((trigger) => trigger.eventType === 'tickets.record.created'));
  assert.ok(
    catalog.actions.some(
      (action) => action.key === 'tickets.sla_policy.archive' && action.risk === 'HIGH',
    ),
  );
  assert.ok(catalog.actions.every((action) => !action.key.includes('http')));
});

void test('validate returns plain errors and never throws', () => {
  const bad = service.validate({
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'action', action: 'shell.exec', inputs: {} }],
  });
  assert.equal(bad.valid, false);
  assert.match(bad.errors.join('\n'), /unknown action "shell\.exec"/);

  const good = service.validate({
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'wait', durationMinutes: 30 }],
  });
  assert.deepEqual(good, { valid: true, errors: [] });
});

void test('createDraft rejects a non-definition before touching the database', async () => {
  await assert.rejects(
    service.createDraft(context, 'test-idempotency-key-0001', {
      name: 'Bad automation',
      definition: {
        trigger: { eventType: 'tickets.record.created' },
        steps: [{ kind: 'sql', query: 'select 1' }],
      },
    }),
    /Definition is not valid/,
  );
});

void test('testRun simulates a candidate definition with zero command execution', async () => {
  let executions = 0;
  const capturing = new AutomationsService(
    {} as PlatformDatabase,
    {
      execute: () => {
        executions += 1;
        return Promise.reject(new Error('must not execute'));
      },
    } as unknown as CommandExecutor,
  );
  const result = await capturing.testRun(context, {
    definition: {
      trigger: { eventType: 'tickets.record.created' },
      steps: [
        {
          kind: 'action',
          action: 'tickets.sla_policy.archive',
          inputs: {
            slaPolicyId: {
              source: 'literal',
              value: 'aaaaaaaa-0000-0000-0000-000000000903',
            },
          },
        },
      ],
    },
    values: { 'event.ticketId': 'aaaaaaaa-0000-0000-0000-000000000901' },
  });
  assert.equal(executions, 0);
  assert.equal(result.sideEffects, 'none');
  assert.equal(result.outcome, 'completed');
  assert.equal(result.approvalParks.length, 1);
  assert.deepEqual(
    result.wouldExecute.map((entry) => entry.action),
    ['tickets.sla_policy.archive'],
  );
  assert.match(result.traceDigest, /^[0-9a-f]{64}$/);
  const again = await capturing.testRun(context, {
    definition: {
      trigger: { eventType: 'tickets.record.created' },
      steps: [
        {
          kind: 'action',
          action: 'tickets.sla_policy.archive',
          inputs: {
            slaPolicyId: {
              source: 'literal',
              value: 'aaaaaaaa-0000-0000-0000-000000000903',
            },
          },
        },
      ],
    },
    values: { 'event.ticketId': 'aaaaaaaa-0000-0000-0000-000000000901' },
  });
  assert.equal(again.traceDigest, result.traceDigest);
});

void test('testRun rejects ambiguous sources and non-object values before simulating', async () => {
  await assert.rejects(service.testRun(context, {}), /exactly one of/);
  await assert.rejects(
    service.testRun(context, { definition: {}, automationId: 'x' }),
    /exactly one of/,
  );
  await assert.rejects(
    service.testRun(context, { definition: {}, values: 'nope' }),
    /must be an object/,
  );
});
