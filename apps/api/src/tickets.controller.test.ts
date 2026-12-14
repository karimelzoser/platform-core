import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { TicketsController } from './tickets.controller.js';
import { TicketsService } from './tickets.service.js';

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ticketId = 'aaaaaaaa-0000-0000-0000-000000000103';

function readerController(): TicketsController {
  return new TicketsController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId,
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'ticket-auth-test',
          correlationId: 'ticket-auth-test',
          actorType: 'USER',
          permissions: ['tickets.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {} as TicketsService,
  );
}

void test('ticket mutations reject a read-only tenant member', async () => {
  const controller = readerController();
  await assert.rejects(
    controller.assignees('Bearer test-token', tenantId, 'ticket-auth-test'),
    ForbiddenException,
  );
  await assert.rejects(
    controller.create(
      Buffer.from('{"title":"A ticket"}'),
      'Bearer test-token',
      tenantId,
      'ticket-auth-test',
      'ticket-create-key',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.addComment(
      ticketId,
      Buffer.from('{"body":"A note"}'),
      'Bearer test-token',
      tenantId,
      'ticket-auth-test',
      'ticket-comment-key',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.update(
      ticketId,
      Buffer.from('{"priority":"HIGH"}'),
      'Bearer test-token',
      tenantId,
      'ticket-auth-test',
      'ticket-update-key',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.assign(
      ticketId,
      Buffer.from('{"assigneeId":null}'),
      'Bearer test-token',
      tenantId,
      'ticket-auth-test',
      'ticket-assignment-key',
    ),
    ForbiddenException,
  );
  await assert.rejects(
    controller.resolution(
      ticketId,
      Buffer.from('{"status":"RESOLVED"}'),
      'Bearer test-token',
      tenantId,
      'ticket-auth-test',
      'ticket-resolution-key',
    ),
    ForbiddenException,
  );
});

void test('ticket detail returns 404 when RLS hides another tenant record', async () => {
  const controller = new TicketsController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId,
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'ticket-hidden-test',
          correlationId: 'ticket-hidden-test',
          actorType: 'USER',
          permissions: ['tickets.read'],
        }),
    } as unknown as AuthenticatedContextService,
    { get: () => Promise.resolve(undefined) } as unknown as TicketsService,
  );
  await assert.rejects(
    controller.get(ticketId, 'Bearer test-token', tenantId, 'ticket-hidden-test'),
    NotFoundException,
  );
});

void test('ticket command input rejects invalid IDs before reaching the service', async () => {
  const controller = new TicketsController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId,
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'ticket-validation-test',
          correlationId: 'ticket-validation-test',
          actorType: 'USER',
          permissions: ['tickets.read', 'tickets.create', 'tickets.update', 'tickets.assign'],
        }),
    } as unknown as AuthenticatedContextService,
    {} as TicketsService,
  );
  await assert.rejects(
    controller.get('not-a-uuid', 'Bearer test-token', tenantId, 'ticket-validation-test'),
    BadRequestException,
  );
  await assert.rejects(
    controller.create(
      Buffer.from('{"title":"Valid","conversationId":"not-a-uuid"}'),
      'Bearer test-token',
      tenantId,
      'ticket-validation-test',
      'ticket-validation-create',
    ),
    BadRequestException,
  );
  await assert.rejects(
    controller.assign(
      ticketId,
      Buffer.from('{"assigneeId":"not-a-uuid"}'),
      'Bearer test-token',
      tenantId,
      'ticket-validation-test',
      'ticket-validation-assign',
    ),
    BadRequestException,
  );
});

void test('ticket list validates filters and passes a bounded query to the service', async () => {
  let captured: unknown;
  const controller = new TicketsController(
    {
      resolve: () =>
        Promise.resolve({
          tenantId,
          actorId: '11111111-1111-1111-1111-111111111111',
          subject: 'test-subject-a',
          requestId: 'ticket-list-test',
          correlationId: 'ticket-list-test',
          actorType: 'USER',
          permissions: ['tickets.read'],
        }),
    } as unknown as AuthenticatedContextService,
    {
      list: (_context: unknown, query: unknown) => {
        captured = query;
        return Promise.resolve({ items: [], total: 0, limit: 50, offset: 0 });
      },
    } as unknown as TicketsService,
  );
  const auth = ['Bearer <redacted>', tenantId, 'ticket-list-test'] as const;

  await controller.list(...auth, 'refund', 'OPEN', 'URGENT', 'unassigned', undefined, undefined);
  assert.deepEqual(captured, {
    search: 'refund',
    status: 'OPEN',
    priority: 'URGENT',
    assigneeId: 'unassigned',
    limit: 50,
    offset: 0,
  });

  await assert.rejects(
    controller.list(...auth, undefined, 'WAITING', undefined, undefined, undefined, undefined),
    /status must be one of/,
  );
  await assert.rejects(
    controller.list(...auth, undefined, undefined, 'CRITICAL', undefined, undefined, undefined),
    /priority must be one of/,
  );
});
