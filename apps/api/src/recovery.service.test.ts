import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandExecutor, TenantRequestContext } from '@platform/command-execution';
import type { PlatformDatabase } from '@platform/database';
import type { MessagingService } from './messaging.service.js';
import {
  RecoveryService,
  recoveryAttemptLinkKey,
  recoveryAttemptMessageKey,
  recoveryAttemptReserveKey,
} from './recovery.service.js';

const attemptId = '22222222-2222-4222-8222-222222222222';
const otherAttemptId = '33333333-3333-4333-8333-333333333333';
const opportunityId = '44444444-4444-4444-8444-444444444444';
const conversationId = '55555555-5555-4555-8555-555555555555';
const messageId = '66666666-6666-4666-8666-666666666666';

void test('message and link idempotency keys derive from attempt identity only', () => {
  // The same reserved attempt always maps to the same keys, regardless of
  // which caller key a retry carries, so a fresh-key retry replays the
  // Messaging command instead of sending a second message.
  assert.equal(recoveryAttemptMessageKey(attemptId), `recovery:attempt:${attemptId}:message`);
  assert.equal(recoveryAttemptLinkKey(attemptId), `recovery:attempt:${attemptId}:link`);
  assert.notEqual(recoveryAttemptMessageKey(attemptId), recoveryAttemptMessageKey(otherAttemptId));
  assert.notEqual(recoveryAttemptMessageKey(attemptId), recoveryAttemptLinkKey(attemptId));
  for (const key of [recoveryAttemptMessageKey(attemptId), recoveryAttemptLinkKey(attemptId)]) {
    assert.ok(key.length >= 16 && key.length <= 200);
  }
});

void test('reserve key is caller-scoped but bounded for maximum-length caller keys', () => {
  const reserveKey = recoveryAttemptReserveKey(opportunityId, 'k'.repeat(200));
  assert.ok(reserveKey.length >= 16 && reserveKey.length <= 200);
  // Same caller key replays its own reservation; a fresh caller key must
  // execute reserve and return the existing RESERVED attempt.
  assert.equal(reserveKey, recoveryAttemptReserveKey(opportunityId, 'k'.repeat(200)));
  assert.notEqual(reserveKey, recoveryAttemptReserveKey(opportunityId, 'another-caller-key-0001'));
  assert.notEqual(reserveKey, recoveryAttemptReserveKey(otherAttemptId, 'k'.repeat(200)));
});

void test('dispatchAttempt reuses attempt-derived message/link keys across fresh caller keys', async () => {
  const commandKeys: Array<{ action: string; idempotencyKey: string }> = [];
  const messageKeys: string[] = [];
  const commands = {
    execute: (
      definition: { action: string },
      request: { idempotencyKey: string },
    ): Promise<{ result: unknown; status: number; replayed: boolean }> => {
      commandKeys.push({ action: definition.action, idempotencyKey: request.idempotencyKey });
      if (definition.action === 'recovery.attempt.reserve') {
        // Both dispatches resolve to the same reserved attempt: the second
        // is the fresh-key retry returning the existing RESERVED attempt.
        return Promise.resolve({
          result: { attemptId, conversationId, body: 'Still interested?' },
          status: 200,
          replayed: false,
        });
      }
      return Promise.resolve({
        result: { attemptId, messageId, status: 'QUEUED' },
        status: 200,
        replayed: false,
      });
    },
  } as unknown as CommandExecutor;
  const messaging = {
    send: (_context: unknown, idempotencyKey: string) => {
      messageKeys.push(idempotencyKey);
      return Promise.resolve({
        result: { messageId, conversationId },
        status: 200,
        replayed: false,
      });
    },
  } as unknown as MessagingService;
  const service = new RecoveryService({} as PlatformDatabase, commands, messaging);
  const context = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorId: '77777777-7777-4777-8777-777777777777',
    actorType: 'USER',
    subject: 'recovery-test',
  } as unknown as TenantRequestContext;
  const input = {
    opportunityId,
    conversationId,
    channel: 'WHATSAPP' as const,
    body: 'Still interested?',
  };

  const first = await service.dispatchAttempt(context, 'recovery-dispatch-key-0001', input);
  const retry = await service.dispatchAttempt(context, 'recovery-dispatch-key-0002', input);

  assert.equal(first.attemptId, attemptId);
  assert.equal(retry.attemptId, attemptId);
  assert.equal(retry.messageId, messageId);
  // Reserve keys differ per caller key (bounded derivations)...
  const reserveKeys = commandKeys
    .filter((entry) => entry.action === 'recovery.attempt.reserve')
    .map((entry) => entry.idempotencyKey);
  assert.equal(reserveKeys.length, 2);
  assert.notEqual(reserveKeys[0], reserveKeys[1]);
  for (const key of reserveKeys) assert.ok(key.length >= 16 && key.length <= 200);
  // ...while message and link keys are identical attempt-derived keys, so
  // the executor replays them instead of duplicating the send.
  assert.deepEqual(messageKeys, [
    recoveryAttemptMessageKey(attemptId),
    recoveryAttemptMessageKey(attemptId),
  ]);
  const linkKeys = commandKeys
    .filter((entry) => entry.action === 'recovery.attempt.link_message')
    .map((entry) => entry.idempotencyKey);
  assert.deepEqual(linkKeys, [
    recoveryAttemptLinkKey(attemptId),
    recoveryAttemptLinkKey(attemptId),
  ]);
});
