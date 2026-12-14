import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAMPAIGN_TERMINAL_STATUSES,
  NON_RETRYABLE_ACTIVITY_ERROR_TYPES,
  RECOVERY_TERMINAL_STATUSES,
  SIGNAL_HISTORY_GUARD_THRESHOLD,
  classifyActivityError,
  deadlineDecision,
  isTerminalStatus,
  shouldContinueAsNew,
  standardActivityOptions,
} from './workflow-policy.js';

void test('snapshot/command profiles keep the pre-standardisation bounds', () => {
  for (const profile of ['snapshot', 'command'] as const) {
    const options = standardActivityOptions(profile);
    assert.equal(options.startToCloseTimeout, '30 seconds');
    assert.equal(options.scheduleToCloseTimeout, '10 minutes');
    assert.equal(options.retry.maximumAttempts, 12);
    assert.equal(options.retry.initialInterval, '1 second');
    assert.equal(options.retry.maximumInterval, '30 seconds');
    assert.deepEqual(options.retry.nonRetryableErrorTypes, [...NON_RETRYABLE_ACTIVITY_ERROR_TYPES]);
    assert.ok(!('heartbeatTimeout' in options), 'short DB activities need no heartbeat');
  }
});

void test('longRunning profile requires heartbeats and bounds attempts', () => {
  const options = standardActivityOptions('longRunning');
  assert.equal(options.heartbeatTimeout, '20 seconds');
  assert.equal(options.retry.maximumAttempts, 5);
});

void test('deadlineDecision distinguishes wait, due and invalid canonical times', () => {
  const now = Date.parse('2026-12-14T00:00:00.000Z');
  assert.deepEqual(deadlineDecision('2026-12-14T00:01:00.000Z', now), {
    kind: 'wait',
    waitMs: 60_000,
  });
  assert.deepEqual(deadlineDecision('2026-12-14T00:00:00.000Z', now), { kind: 'due' });
  assert.deepEqual(deadlineDecision('2026-12-13T23:59:00.000Z', now), { kind: 'due' });
  assert.deepEqual(deadlineDecision('not-a-date', now), { kind: 'invalid' });
});

void test('terminal statuses end each family workflow', () => {
  assert.ok(isTerminalStatus(RECOVERY_TERMINAL_STATUSES, 'EXPIRED'));
  assert.ok(!isTerminalStatus(RECOVERY_TERMINAL_STATUSES, 'ACTIVE'));
  assert.ok(isTerminalStatus(CAMPAIGN_TERMINAL_STATUSES, 'RUNNING'));
  assert.ok(!isTerminalStatus(CAMPAIGN_TERMINAL_STATUSES, 'PAUSED'));
});

void test('signal history guard trips only at the threshold', () => {
  assert.ok(!shouldContinueAsNew(SIGNAL_HISTORY_GUARD_THRESHOLD - 1));
  assert.ok(shouldContinueAsNew(SIGNAL_HISTORY_GUARD_THRESHOLD));
});

void test('deterministic activity faults are non-retryable', () => {
  const zod = new Error('invalid reference');
  zod.name = 'ZodError';
  assert.deepEqual(classifyActivityError(zod).type, 'InvalidWorkflowReference');
  assert.ok(classifyActivityError(zod).nonRetryable);
  assert.equal(
    classifyActivityError(new Error('Recovery workflow tenant mismatch')).type,
    'WorkflowTenantMismatch',
  );
  assert.equal(
    classifyActivityError(new Error('Committed campaign workflow origin was not found')).type,
    'WorkflowOriginNotFound',
  );
  assert.equal(
    classifyActivityError(new Error('Campaign run was not found')).type,
    'WorkflowResourceNotFound',
  );
  const denied = Object.assign(new Error('denied'), { code: 'authorization_denied' });
  assert.deepEqual(classifyActivityError(denied), {
    type: 'AuthorizationDenied',
    nonRetryable: true,
    message: 'denied',
  });
});

void test('transient activity faults stay retryable', () => {
  for (const error of [
    new Error('connection terminated'),
    new Error('Recovery expiry is not due'),
    Object.assign(new Error('busy'), { code: 'idempotency_in_progress' }),
    'not an error object',
  ]) {
    assert.ok(!classifyActivityError(error).nonRetryable, String(error));
  }
});

void test('every classified non-retryable type is in the retry policy list', () => {
  for (const error of [
    Object.assign(new Error('x'), { name: 'ZodError' }),
    new Error('tenant mismatch'),
    Object.assign(new Error('x'), { code: 'approval_unavailable' }),
    Object.assign(new Error('x'), { code: 'approval_required' }),
  ]) {
    const classified = classifyActivityError(error);
    assert.ok(classified.nonRetryable);
    assert.ok(
      (NON_RETRYABLE_ACTIVITY_ERROR_TYPES as readonly string[]).includes(classified.type),
      classified.type,
    );
  }
});
