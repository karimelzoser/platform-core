import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CommandExecutionError,
  CommandExecutor,
  assertValidIdempotencyKey,
  commandRequestFingerprint,
  derivedIdempotencyKey,
  requestFingerprint,
  sanitizeForAudit,
  type CommandFingerprintParts,
} from './index.js';

void test('request fingerprints are stable across object key order', () => {
  assert.equal(
    requestFingerprint({ customerId: 'a', update: { name: 'Ada', city: 'Cairo' } }),
    requestFingerprint({ update: { city: 'Cairo', name: 'Ada' }, customerId: 'a' }),
  );
});

void test('audit sanitization recursively redacts credential-shaped fields', () => {
  assert.deepEqual(
    sanitizeForAudit({
      authorization: 'Bearer private',
      profile: { password: 'hidden', displayName: 'Ada' },
    }),
    { authorization: '[REDACTED]', profile: { password: '[REDACTED]', displayName: 'Ada' } },
  );
});

void test('idempotency fingerprints distinguish changed expiry dates', () => {
  const original = { expiresAt: new Date('2026-10-12T10:00:00.000Z') };
  assert.equal(
    requestFingerprint(original),
    requestFingerprint({ expiresAt: '2026-10-12T10:00:00.000Z' }),
  );
  assert.notEqual(
    requestFingerprint(original),
    requestFingerprint({ expiresAt: new Date('2026-10-13T10:00:00.000Z') }),
  );
  assert.throws(() => requestFingerprint({ expiresAt: new Date('invalid') }));
});

const baseParts: CommandFingerprintParts = {
  action: 'tickets.sla_policy.archive',
  resource: { type: 'ticket_sla_policy', id: 'policy-1' },
  actorId: 'actor-1',
  // Path-parameter commands can carry an empty input; the fingerprint must
  // still distinguish which resource the key was first used against.
  input: {},
};

void test('command fingerprint is stable for a legitimate same-actor same-resource retry', () => {
  assert.equal(commandRequestFingerprint(baseParts), commandRequestFingerprint({ ...baseParts }));
});

void test('command fingerprint distinguishes cross-resource key reuse with empty input', () => {
  assert.notEqual(
    commandRequestFingerprint(baseParts),
    commandRequestFingerprint({
      ...baseParts,
      resource: { type: 'ticket_sla_policy', id: 'policy-2' },
    }),
  );
  assert.notEqual(
    commandRequestFingerprint(baseParts),
    commandRequestFingerprint({
      ...baseParts,
      resource: { type: 'ticket', id: 'policy-1' },
    }),
  );
});

void test('command fingerprint distinguishes cross-actor key reuse', () => {
  assert.notEqual(
    commandRequestFingerprint(baseParts),
    commandRequestFingerprint({ ...baseParts, actorId: 'actor-2' }),
  );
});

void test('command fingerprint distinguishes action and input changes', () => {
  assert.notEqual(
    commandRequestFingerprint(baseParts),
    commandRequestFingerprint({ ...baseParts, action: 'tickets.sla_policy.create' }),
  );
  assert.notEqual(
    commandRequestFingerprint(baseParts),
    commandRequestFingerprint({ ...baseParts, input: { reason: 'changed' } }),
  );
});

void test('generated resource ids do not break create retry fingerprints', () => {
  const create: CommandFingerprintParts = {
    action: 'messaging.conversation.reply',
    resource: { type: 'messaging.message', id: 'message-attempt-1' },
    resourceIdentity: 'generated',
    actorId: 'actor-1',
    input: { conversationId: 'conversation-1', body: 'hello' },
  };
  // A retry mints a new message id but is the same request: same fingerprint.
  assert.equal(
    commandRequestFingerprint(create),
    commandRequestFingerprint({
      ...create,
      resource: { type: 'messaging.message', id: 'message-attempt-2' },
    }),
  );
  // Actor, resource type, and input still bind generated-resource commands.
  assert.notEqual(
    commandRequestFingerprint(create),
    commandRequestFingerprint({ ...create, actorId: 'actor-2' }),
  );
  assert.notEqual(
    commandRequestFingerprint(create),
    commandRequestFingerprint({
      ...create,
      input: { conversationId: 'conversation-1', body: 'different' },
    }),
  );
});

void test('idempotency keys are bounded to 16-200 characters', () => {
  assert.equal(assertValidIdempotencyKey('a'.repeat(16)), 'a'.repeat(16));
  assert.equal(assertValidIdempotencyKey('a'.repeat(200)), 'a'.repeat(200));
  assert.equal(assertValidIdempotencyKey(`  ${'a'.repeat(16)}  `), 'a'.repeat(16));
  for (const invalid of ['', 'short-key', 'a'.repeat(15), 'a'.repeat(201)]) {
    assert.throws(
      () => assertValidIdempotencyKey(invalid),
      (error: unknown) =>
        error instanceof CommandExecutionError && error.code === 'idempotency_conflict',
    );
  }
});

void test('executor rejects out-of-bound idempotency keys before authorization or storage', async () => {
  const executor = new CommandExecutor(undefined as never, undefined as never);
  await assert.rejects(
    executor.execute(
      {
        action: 'tickets.sla_policy.archive',
        permission: 'tickets.sla.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'ticket_sla_policy', id: 'policy-1' }),
        event: { type: 'tickets.sla_policy.archived', data: () => ({}) },
        execute: () => Promise.resolve({}),
      },
      {
        context: undefined as never,
        input: {},
        idempotencyKey: 'too-short',
      },
    ),
    (error: unknown) => error instanceof CommandExecutionError && /16-200/u.test(error.message),
  );
});

void test('derived idempotency keys stay bounded for maximum-length caller keys', () => {
  const derived = derivedIdempotencyKey(
    'campaigns:recipient:00000000-0000-4000-8000-000000000001:reserve',
    'k'.repeat(200),
  );
  assert.ok(derived.length >= 16 && derived.length <= 200);
  assert.equal(
    derived,
    derivedIdempotencyKey(
      'campaigns:recipient:00000000-0000-4000-8000-000000000001:reserve',
      'k'.repeat(200),
    ),
  );
  assert.notEqual(
    derived,
    derivedIdempotencyKey(
      'campaigns:recipient:00000000-0000-4000-8000-000000000001:reserve',
      'other-caller-key-0001',
    ),
  );
});
