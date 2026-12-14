import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from '@temporalio/client';
import {
  COORDINATION_MAX_DELIVER,
  coordinationFailureAction,
  handleCoordinationFailure,
  isAlreadyStartedError,
  startOrSignalWorkflow,
  type CoordinationMessage,
} from './coordination-support.js';

function fakeMessage(deliveryCount: number) {
  const calls: string[] = [];
  const message: CoordinationMessage = {
    info: { streamSequence: 42, deliveryCount },
    ack: () => calls.push('ack'),
    nak: (delay) => calls.push(`nak:${String(delay)}`),
    term: () => calls.push('term'),
  };
  return { message, calls };
}

void test('coordination failures nak until the final delivery, then dead-letter', () => {
  assert.equal(coordinationFailureAction(1), 'nak');
  assert.equal(coordinationFailureAction(COORDINATION_MAX_DELIVER - 1), 'nak');
  assert.equal(coordinationFailureAction(COORDINATION_MAX_DELIVER), 'dead-letter');

  const logs: Array<Record<string, unknown>> = [];
  const early = fakeMessage(2);
  assert.equal(
    handleCoordinationFailure('recovery', early.message, new Error('nats down'), (e) =>
      logs.push(e),
    ),
    'nak',
  );
  assert.deepEqual(early.calls, ['nak:5000']);
  assert.equal(logs[0]?.event, 'recovery_event_coordination_failed');
  assert.equal(logs[0]?.error, 'nats down');

  const poison = fakeMessage(COORDINATION_MAX_DELIVER);
  assert.equal(
    handleCoordinationFailure('campaign', poison.message, new Error('bad event'), (e) =>
      logs.push(e),
    ),
    'dead-letter',
  );
  assert.deepEqual(poison.calls, ['term']);
  const deadLetter = logs[1];
  assert.equal(deadLetter?.event, 'coordination_dead_letter');
  assert.equal(deadLetter.family, 'campaign');
  assert.equal(deadLetter.streamSequence, 42);
  assert.equal(deadLetter.deliveryCount, COORDINATION_MAX_DELIVER);
});

void test('already-started detection covers the SDK error shape', () => {
  const error = new Error('already started');
  error.name = 'WorkflowExecutionAlreadyStartedError';
  assert.ok(isAlreadyStartedError(error));
  assert.ok(!isAlreadyStartedError(new Error('other')));
  assert.ok(!isAlreadyStartedError('nope'));
});

function fakeClient(behaviour: 'ok' | 'already-started' | 'fail') {
  const calls: Array<{ method: string; options: Record<string, unknown> }> = [];
  const invoke = (method: string) => (workflowType: string, options: Record<string, unknown>) => {
    calls.push({ method, options: { workflowType, ...options } });
    if (behaviour === 'ok') return Promise.resolve({});
    const error = new Error(behaviour);
    if (behaviour === 'already-started') error.name = 'WorkflowExecutionAlreadyStartedError';
    return Promise.reject(error);
  };
  const client = {
    workflow: { start: invoke('start'), signalWithStart: invoke('signalWithStart') },
  } as unknown as Client;
  return { client, calls };
}

const base = {
  workflowType: 'recoveryExpiryWorkflow',
  taskQueue: 'platform-recovery-v1',
  workflowId: 'recovery:tenant:opportunity',
  reference: { tenantId: 't' },
  signalName: 'refreshRecovery',
} as const;

void test('creation events start with deterministic ID and REJECT_DUPLICATE', async () => {
  const { client, calls } = fakeClient('ok');
  await startOrSignalWorkflow({ client, ...base, mode: 'start' });
  assert.equal(calls[0]?.method, 'start');
  assert.equal(calls[0]?.options.workflowId, base.workflowId);
  assert.equal(calls[0]?.options.workflowIdReusePolicy, 'REJECT_DUPLICATE');
});

void test('lifecycle events signal-with-start; duplicates resolve as success', async () => {
  const { client, calls } = fakeClient('already-started');
  await startOrSignalWorkflow({ client, ...base, mode: 'signal' });
  assert.equal(calls[0]?.method, 'signalWithStart');
  assert.equal(calls[0]?.options.signal, 'refreshRecovery');
  const start = fakeClient('already-started');
  await startOrSignalWorkflow({ client: start.client, ...base, mode: 'start' });
});

void test('non-duplicate start failures still propagate for nak/dead-letter', async () => {
  const { client } = fakeClient('fail');
  await assert.rejects(startOrSignalWorkflow({ client, ...base, mode: 'start' }), /fail/);
});
