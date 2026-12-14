import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { MessagingController } from './messaging.controller.js';
import { MessagingService } from './messaging.service.js';

const conversationId = 'aaaaaaaa-0000-0000-0000-000000000101';

void test('conversation handover rejects a reader without handover permission', async () => {
  const controller = new MessagingController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'handover-auth-test',
          correlationId: 'handover-auth-test',
          actorType: 'USER',
          permissions: ['messaging.conversations.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {} as MessagingService,
  );

  await assert.rejects(
    controller.handover(
      conversationId,
      Buffer.from('{"mode":"HUMAN"}'),
      'Bearer test-token',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'handover-auth-test',
      'handover-idempotency-key',
    ),
    ForbiddenException,
  );
});

void test('conversation operations reject a reader without write permissions', async () => {
  const controller = new MessagingController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'conversation-operation-auth-test',
          correlationId: 'conversation-operation-auth-test',
          actorType: 'USER',
          permissions: ['messaging.conversations.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {} as MessagingService,
  );

  await assert.rejects(
    controller.assign(
      conversationId,
      Buffer.from('{"assigneeId":"11111111-1111-1111-1111-111111111111"}'),
      'Bearer test-token',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'conversation-operation-auth-test',
      'assignment-idempotency-key',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.status(
      conversationId,
      Buffer.from('{"status":"CLOSED"}'),
      'Bearer test-token',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'conversation-operation-auth-test',
      'status-idempotency-key',
    ),
    ForbiddenException,
  );
});

void test('message templates require their dedicated permissions', async () => {
  const controller = new MessagingController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'template-auth-test',
          correlationId: 'template-auth-test',
          actorType: 'USER',
          permissions: ['messaging.conversations.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {} as MessagingService,
  );

  await assert.rejects(
    controller.templates(
      'Bearer test-token',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'template-auth-test',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.createTemplate(
      Buffer.from('{"name":"Welcome","locale":"en","body":"Hello"}'),
      'Bearer test-token',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'template-auth-test',
      'template-idempotency-key',
    ),
    ForbiddenException,
  );
});

void test('inbox list validates filters and passes a bounded query to the service', async () => {
  let captured: unknown;
  const controller = new MessagingController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'inbox-list-test',
          correlationId: 'inbox-list-test',
          actorType: 'USER',
          permissions: ['messaging.conversations.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {
      listConversations: (_context: unknown, query: unknown) => {
        captured = query;
        return Promise.resolve({ items: [], total: 0, limit: 50, offset: 0 });
      },
    } as unknown as MessagingService,
  );
  const auth = [
    'Bearer <redacted>',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'inbox-list-test',
  ] as const;

  await controller.list(...auth, ' Mona ', 'OPEN', 'WHATSAPP', 'unassigned', 'UNREAD', '10', '20');
  assert.deepEqual(captured, {
    search: 'Mona',
    status: 'OPEN',
    channel: 'WHATSAPP',
    assigneeId: 'unassigned',
    readState: 'UNREAD',
    limit: 10,
    offset: 20,
  });

  await assert.rejects(
    controller.list(
      ...auth,
      undefined,
      'ARCHIVED',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ),
    /status must be one of/,
  );
  await assert.rejects(
    controller.list(
      ...auth,
      undefined,
      undefined,
      'SMS',
      undefined,
      undefined,
      undefined,
      undefined,
    ),
    /channel must be one of/,
  );
  await assert.rejects(
    controller.list(
      ...auth,
      undefined,
      undefined,
      undefined,
      'me',
      undefined,
      undefined,
      undefined,
    ),
    /assigneeId must be a UUID/,
  );
  await assert.rejects(
    controller.list(
      ...auth,
      undefined,
      undefined,
      undefined,
      undefined,
      'SEEN',
      undefined,
      undefined,
    ),
    /readState must be one of/,
  );
  await assert.rejects(
    controller.list(
      ...auth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '101',
      undefined,
    ),
    /limit must be an integer/,
  );
});

void test('read-state commands carry no user id and validate the state', async () => {
  const calls: unknown[] = [];
  const controller = new MessagingController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'read-state-test',
          correlationId: 'read-state-test',
          actorType: 'USER',
          permissions: ['messaging.conversations.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {
      setReadState: (_context: unknown, key: unknown, id: unknown, state: unknown) => {
        calls.push({ key, id, state });
        return Promise.resolve({
          result: { conversationId: id, state },
          status: 200,
          replayed: false,
        });
      },
      getReadState: () => Promise.resolve(null),
    } as unknown as MessagingService,
  );
  const auth = [
    'Bearer <redacted>',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'read-state-test',
  ] as const;

  // A userId in the body is ignored: the actor is the only row that changes.
  await controller.setReadState(
    conversationId,
    Buffer.from('{"state":"UNREAD","userId":"22222222-2222-2222-2222-222222222222"}'),
    ...auth,
    'read-state-idempotency-key',
  );
  assert.deepEqual(calls, [
    { key: 'read-state-idempotency-key', id: conversationId, state: 'UNREAD' },
  ]);

  await assert.rejects(
    controller.setReadState(
      conversationId,
      Buffer.from('{"state":"SEEN"}'),
      ...auth,
      'key-0000000000000001',
    ),
    BadRequestException,
  );
  await assert.rejects(controller.readState(conversationId, ...auth), NotFoundException);
});
