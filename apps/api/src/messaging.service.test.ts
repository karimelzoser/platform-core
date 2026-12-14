import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type CommandDefinition,
  type CommandExecutor,
  type CommandRequest,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { ApiDatabaseService } from './api-database.service.js';
import {
  deriveConversationUnread,
  messageConsentBlocked,
  MessagingService,
} from './messaging.service.js';

const context: TenantRequestContext = {
  tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  actorId: '11111111-1111-1111-1111-111111111111',
  subject: 'test-subject-a',
  requestId: 'messaging-handover-test',
  correlationId: 'messaging-handover-test',
  actorType: 'USER',
  permissions: ['messaging.conversations.handover'],
};

type HandoverInput = { conversationId: string; mode: 'AI' | 'COPILOT' | 'HUMAN' | 'PAUSED' };
type HandoverResult = { conversationId: string; mode: string };

void test('conversation handover declares an audited, idempotent outbox command', async () => {
  let captured:
    | {
        definition: CommandDefinition<HandoverInput, HandoverResult>;
        request: CommandRequest<HandoverInput>;
      }
    | undefined;
  const execute = (
    definition: CommandDefinition<HandoverInput, HandoverResult>,
    request: CommandRequest<HandoverInput>,
  ): Promise<CommandResult<HandoverResult>> => {
    captured = { definition, request };
    return Promise.resolve({
      result: { conversationId: request.input.conversationId, mode: request.input.mode },
      status: 200,
      replayed: false,
    });
  };
  const service = new MessagingService(
    {} as ApiDatabaseService,
    { execute } as unknown as CommandExecutor,
  );

  const result = await service.handover(
    context,
    'handover-idempotency-key',
    'aaaaaaaa-0000-0000-0000-000000000101',
    'HUMAN',
  );

  assert.deepEqual(result, {
    result: { conversationId: 'aaaaaaaa-0000-0000-0000-000000000101', mode: 'HUMAN' },
    status: 200,
    replayed: false,
  });
  assert.ok(captured);
  assert.equal(captured.definition.action, 'messaging.conversation.handover');
  assert.equal(captured.definition.permission, 'messaging.conversations.handover');
  assert.equal(captured.definition.risk, 'MEDIUM');
  assert.equal(captured.request.idempotencyKey, 'handover-idempotency-key');
  assert.deepEqual(captured.definition.resource(captured.request.input), {
    type: 'messaging.conversation',
    id: 'aaaaaaaa-0000-0000-0000-000000000101',
  });
  assert.deepEqual(captured.definition.audit?.afterState?.(captured.request.input, result.result), {
    conversationId: 'aaaaaaaa-0000-0000-0000-000000000101',
    mode: 'HUMAN',
  });
  assert.deepEqual(captured.definition.event, {
    type: 'messaging.conversation.handed_over',
    data: captured.definition.event.data,
  });
  assert.deepEqual(captured.definition.event.data(captured.request.input, result.result), {
    conversationId: 'aaaaaaaa-0000-0000-0000-000000000101',
    mode: 'HUMAN',
  });
});

void test('unread derivation: backfill, explicit unread, and new inbound', () => {
  const inbound = '2026-12-14T08:00:00.000Z';
  const outbound = '2026-12-14T09:00:00.000Z';
  // Backfill (no row: never opened, incl. pre-0050 conversations).
  assert.equal(
    deriveConversationUnread({ lastInboundAt: inbound, lastOutboundAt: null, readState: null }),
    true,
  );
  assert.equal(
    deriveConversationUnread({ lastInboundAt: inbound, lastOutboundAt: outbound, readState: null }),
    false,
  );
  assert.equal(
    deriveConversationUnread({ lastInboundAt: outbound, lastOutboundAt: inbound, readState: null }),
    true,
  );
  assert.equal(
    deriveConversationUnread({ lastInboundAt: null, lastOutboundAt: outbound, readState: null }),
    false,
  );
  assert.equal(
    deriveConversationUnread({ lastInboundAt: null, lastOutboundAt: null, readState: null }),
    false,
  );
  // Equal timestamps are not strictly after: read.
  assert.equal(
    deriveConversationUnread({ lastInboundAt: inbound, lastOutboundAt: inbound, readState: null }),
    false,
  );
  // Explicit mark-unread wins even with no inbound message.
  assert.equal(
    deriveConversationUnread({
      lastInboundAt: null,
      lastOutboundAt: outbound,
      readState: { explicitlyUnread: true, lastReadAt: outbound },
    }),
    true,
  );
  // Read through the last inbound; a newer inbound re-opens unread.
  assert.equal(
    deriveConversationUnread({
      lastInboundAt: inbound,
      lastOutboundAt: null,
      readState: { explicitlyUnread: false, lastReadAt: outbound },
    }),
    false,
  );
  assert.equal(
    deriveConversationUnread({
      lastInboundAt: outbound,
      lastOutboundAt: null,
      readState: { explicitlyUnread: false, lastReadAt: inbound },
    }),
    true,
  );
});

type ReadStateInput = { conversationId: string; state: 'READ' | 'UNREAD' };
type ReadStateResult = {
  conversationId: string;
  state: string;
  isUnread: boolean;
  lastReadAt: string | null;
};

void test('mark-read and mark-unread are audited commands bound to the actor only', async () => {
  const captured: Array<{
    definition: CommandDefinition<ReadStateInput, ReadStateResult>;
    request: CommandRequest<ReadStateInput>;
  }> = [];
  const execute = (
    definition: CommandDefinition<ReadStateInput, ReadStateResult>,
    request: CommandRequest<ReadStateInput>,
  ): Promise<CommandResult<ReadStateResult>> => {
    captured.push({ definition, request });
    return Promise.resolve({
      result: {
        conversationId: request.input.conversationId,
        state: request.input.state,
        isUnread: request.input.state === 'UNREAD',
        lastReadAt: null,
      },
      status: 200,
      replayed: false,
    });
  };
  const service = new MessagingService(
    {} as ApiDatabaseService,
    { execute } as unknown as CommandExecutor,
  );
  const readerContext: TenantRequestContext = {
    ...context,
    permissions: ['messaging.conversations.read'],
  };
  const conversationId = 'aaaaaaaa-0000-0000-0000-000000000101';

  await service.setReadState(readerContext, 'mark-read-idempotency-key', conversationId, 'READ');
  await service.setReadState(
    readerContext,
    'mark-unread-idempotency-key',
    conversationId,
    'UNREAD',
  );

  assert.equal(captured.length, 2);
  assert.equal(captured[0]?.definition.action, 'messaging.conversation.mark_read');
  assert.equal(captured[0]?.definition.event.type, 'messaging.conversation.marked_read');
  assert.equal(captured[1]?.definition.action, 'messaging.conversation.mark_unread');
  assert.equal(captured[1]?.definition.event.type, 'messaging.conversation.marked_unread');
  for (const entry of captured) {
    assert.equal(entry.definition.permission, 'messaging.conversations.read');
    assert.equal(entry.definition.risk, 'LOW');
    assert.deepEqual(entry.definition.resource(entry.request.input), {
      type: 'messaging.conversation',
      id: conversationId,
    });
    // No user id anywhere in the command input: the row is the actor's.
    assert.deepEqual(Object.keys(entry.request.input).sort(), ['conversationId', 'state']);
    assert.equal(entry.request.context.actorId, readerContext.actorId);
  }

  await assert.rejects(
    service.setReadState(
      { ...readerContext, actorId: null },
      'mark-read-idempotency-key-2',
      conversationId,
      'READ',
    ),
    /user actor is required/,
  );
});

void test('message consent gate blocks opt-out and active suppression only', () => {
  const now = new Date('2026-12-14T00:00:00.000Z');
  assert.equal(
    messageConsentBlocked({
      consentStatus: 'OPTED_OUT',
      suppressedUntil: null,
      campaignSuppressed: false,
      now,
    }),
    true,
  );
  assert.equal(
    messageConsentBlocked({
      consentStatus: 'OPTED_IN',
      suppressedUntil: null,
      campaignSuppressed: true,
      now,
    }),
    true,
  );
  assert.equal(
    messageConsentBlocked({
      consentStatus: 'UNKNOWN',
      suppressedUntil: '2026-12-15T00:00:00.000Z',
      campaignSuppressed: false,
      now,
    }),
    true,
  );
  assert.equal(
    messageConsentBlocked({
      consentStatus: 'UNKNOWN',
      suppressedUntil: '2026-12-13T00:00:00.000Z',
      campaignSuppressed: false,
      now,
    }),
    false,
  );
  assert.equal(
    messageConsentBlocked({
      consentStatus: null,
      suppressedUntil: null,
      campaignSuppressed: false,
      now,
    }),
    false,
  );
});
