import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalActionDigest, type ApprovalAction } from '@platform/contracts';
import { PostgresQueryCompiler } from 'kysely';
import {
  ApprovalRequestError,
  ApprovalRequestService,
  assertApprovalDecidable,
  type ApprovalActorContext,
} from './approval-requests.js';
import {
  ApprovalRequiredError,
  CommandExecutor,
  commandRequestFingerprint,
  type CommandDefinition,
  type TenantRequestContext,
} from './index.js';

/**
 * In-memory transaction double: captures every compiled SQL statement and
 * answers from a handler, so approval binding logic is tested without a
 * database. It implements the Kysely executor surface raw SQL needs.
 */
interface CapturedQuery {
  sql: string;
  parameters: readonly unknown[];
}

class FakeTransaction {
  public readonly queries: CapturedQuery[] = [];

  public constructor(
    private readonly handler: (query: CapturedQuery) => Record<string, unknown>[],
  ) {}

  public getExecutor() {
    const compiler = new PostgresQueryCompiler();
    const executor = {
      transformQuery: (node: unknown) => node,
      compileQuery: (node: never, queryId: never) => compiler.compileQuery(node, queryId),
      executeQuery: (compiled: CapturedQuery) => {
        this.queries.push(compiled);
        return Promise.resolve({ rows: this.handler(compiled) });
      },
      withPlugins: () => executor,
    };
    return executor;
  }

  public sqlText(): string {
    return this.queries.map((query) => query.sql).join('\n');
  }
}

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const requesterId = '11111111-1111-4111-8111-111111111111';
const coRequesterId = '22222222-2222-4222-8222-222222222222';
const approverId = '33333333-3333-4333-8333-333333333333';

function context(actorId: string, permissions: string[]): ApprovalActorContext {
  return {
    tenantId,
    actorId,
    subject: `subject-${actorId}`,
    requestId: 'request-1',
    correlationId: 'correlation-1',
    actorType: 'USER',
    permissions,
  };
}

const refundAction: ApprovalAction = {
  action: 'commerce.refund.issue',
  permission: 'commerce.refunds.issue',
  risk: 'CRITICAL',
  resource: { type: 'returns.request', id: 'request-9', tenantId },
  input: { requestId: 'request-9', amountMinor: 5000 },
};

function serviceWith(fake: FakeTransaction): ApprovalRequestService {
  return new ApprovalRequestService(undefined as never, (_context, operation) =>
    operation(fake as never),
  );
}

void test('request binds the digest to the requester; co-requesters get distinct rows', async () => {
  const insertedIds = ['approval-a', 'approval-b'];
  const fake = new FakeTransaction((query) => {
    if (query.sql.includes('insert into policy.approval_requests')) {
      return [
        {
          id: insertedIds.shift(),
          status: 'REQUESTED',
          expires_at: new Date('2026-12-15T00:00:00.000Z'),
        },
      ];
    }
    return [];
  });
  const service = serviceWith(fake);
  const first = await service.request(
    context(requesterId, ['commerce.refunds.issue']),
    refundAction,
  );
  const second = await service.request(
    context(coRequesterId, ['commerce.refunds.issue']),
    refundAction,
  );

  assert.equal(first.approvalId, 'approval-a');
  assert.equal(second.approvalId, 'approval-b');
  assert.equal(first.actionDigest, approvalActionDigest(refundAction, requesterId));
  assert.equal(second.actionDigest, approvalActionDigest(refundAction, coRequesterId));
  assert.notEqual(first.actionDigest, second.actionDigest);
  // Each insert carries its own requested_by, and request audit + outbox
  // rows are written in the same transaction.
  const inserts = fake.queries.filter((query) =>
    query.sql.includes('insert into policy.approval_requests'),
  );
  assert.equal(inserts[0]?.parameters[2], requesterId);
  assert.equal(inserts[1]?.parameters[2], coRequesterId);
  assert.match(fake.sqlText(), /insert into platform\.audit_log/);
  assert.match(fake.sqlText(), /insert into platform\.outbox_events/);
  assert.ok(fake.queries.some((query) => query.parameters.includes('policy.approval.requested')));
});

void test('re-request expires a stale REQUESTED row before recreating it', async () => {
  const fake = new FakeTransaction((query) => {
    if (query.sql.includes('insert into policy.approval_requests')) {
      return [
        { id: 'approval-fresh', status: 'REQUESTED', expires_at: new Date(Date.now() + 60_000) },
      ];
    }
    return [];
  });
  const record = await serviceWith(fake).request(
    context(requesterId, ['commerce.refunds.issue']),
    refundAction,
  );
  assert.equal(record.approvalId, 'approval-fresh');
  const expireIndex = fake.queries.findIndex(
    (query) =>
      query.sql.includes("set status = 'EXPIRED'") && query.sql.includes('expires_at <= now()'),
  );
  const insertIndex = fake.queries.findIndex((query) =>
    query.sql.includes('insert into policy.approval_requests'),
  );
  assert.ok(expireIndex >= 0 && expireIndex < insertIndex);
});

function approvalRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    action: refundAction.action,
    permission: refundAction.permission,
    risk: refundAction.risk,
    resource_type: refundAction.resource.type,
    resource_id: refundAction.resource.id,
    status: 'REQUESTED',
    requested_by: requesterId,
    request_snapshot: { ...refundAction, requestedBy: requesterId },
    expires_at: new Date(Date.now() + 3_600_000),
    ...overrides,
  };
}

void test('decide blocks self-approval and writes no decision', async () => {
  const fake = new FakeTransaction((query) =>
    query.sql.includes('from policy.approval_requests') ? [approvalRow()] : [],
  );
  await assert.rejects(
    serviceWith(fake).decide(
      context(requesterId, ['policy.approvals.decide', 'commerce.refunds.issue']),
      '11111111-1111-4111-8111-111111111111',
      'APPROVED',
    ),
    (error: unknown) => error instanceof ApprovalRequestError && error.code === 'self_approval',
  );
  assert.doesNotMatch(fake.sqlText(), /set status = \$1, decided_by/);
});

void test('decide requires both the decide permission and the underlying permission', async () => {
  const decideOnly = new FakeTransaction((query) =>
    query.sql.includes('from policy.approval_requests') ? [approvalRow()] : [],
  );
  await assert.rejects(
    serviceWith(decideOnly).decide(
      context(approverId, ['policy.approvals.decide']),
      '11111111-1111-4111-8111-111111111111',
      'APPROVED',
    ),
    (error: unknown) => error instanceof ApprovalRequestError && error.code === 'permission_denied',
  );

  const underlyingOnly = new FakeTransaction((query) =>
    query.sql.includes('from policy.approval_requests') ? [approvalRow()] : [],
  );
  await assert.rejects(
    serviceWith(underlyingOnly).decide(
      context(approverId, ['commerce.refunds.issue']),
      '11111111-1111-4111-8111-111111111111',
      'APPROVED',
    ),
    (error: unknown) => error instanceof ApprovalRequestError && error.code === 'permission_denied',
  );

  // The pure guard agrees for HIGH risk too.
  assert.throws(
    () => {
      assertApprovalDecidable({
        permissions: ['policy.approvals.decide'],
        permission: 'campaigns.send',
        risk: 'HIGH',
        requestedBy: requesterId,
        actorKey: approverId,
        status: 'REQUESTED',
        expiresAt: new Date(Date.now() + 60_000),
        now: new Date(),
      });
    },
    (error: unknown) => error instanceof ApprovalRequestError && error.code === 'permission_denied',
  );
});

void test('decide writes audit and outbox in the same transaction as the decision', async () => {
  const fake = new FakeTransaction((query) => {
    if (query.sql.includes('from policy.approval_requests')) return [approvalRow()];
    if (query.sql.includes('update policy.approval_requests')) {
      return [{ id: '11111111-1111-4111-8111-111111111111', status: 'APPROVED' }];
    }
    return [];
  });
  const record = await serviceWith(fake).decide(
    context(approverId, ['policy.approvals.decide', 'commerce.refunds.issue']),
    '11111111-1111-4111-8111-111111111111',
    'APPROVED',
  );
  assert.deepEqual(record, {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'APPROVED',
    action: refundAction.action,
    risk: 'CRITICAL',
    requestedBy: requesterId,
    decidedBy: approverId,
  });
  const update = fake.queries.find((query) =>
    query.sql.includes('update policy.approval_requests'),
  );
  assert.ok(update?.parameters.includes(approverId));
  assert.ok(update?.sql.includes('requested_by is distinct from'));
  assert.ok(
    fake.queries.some(
      (query) =>
        query.sql.includes('insert into platform.audit_log') &&
        query.parameters.includes('policy.approval.decision'),
    ),
  );
  assert.ok(
    fake.queries.some(
      (query) =>
        query.sql.includes('insert into platform.outbox_events') &&
        query.parameters.includes('policy.approval.decided') &&
        query.parameters.includes('approval:11111111-1111-4111-8111-111111111111:decided'),
    ),
  );
});

void test('deciding an expired request marks it EXPIRED with audit and outbox, then fails', async () => {
  const fake = new FakeTransaction((query) =>
    query.sql.includes('from policy.approval_requests')
      ? [approvalRow({ expires_at: new Date(Date.now() - 60_000) })]
      : [],
  );
  await assert.rejects(
    serviceWith(fake).decide(
      context(approverId, ['policy.approvals.decide', 'commerce.refunds.issue']),
      '11111111-1111-4111-8111-111111111111',
      'APPROVED',
    ),
    (error: unknown) => error instanceof ApprovalRequestError && error.code === 'approval_expired',
  );
  assert.match(fake.sqlText(), /set status = 'EXPIRED'/);
  assert.ok(fake.queries.some((query) => query.parameters.includes('policy.approval.expired')));
});

// --- CommandExecutor generic approval creation, with a fake database ---

function fakeDatabase(handler: (query: CapturedQuery) => Record<string, unknown>[]) {
  const fake = new FakeTransaction(handler);
  const database = {
    transaction: () => ({
      execute: (operation: (transaction: unknown) => Promise<unknown>) => operation(fake),
    }),
  };
  return { fake, database: database as never };
}

const tenantContext: TenantRequestContext = {
  ...context(requesterId, ['commerce.refunds.issue']),
};

const definition: CommandDefinition<
  { requestId: string; amountMinor: number },
  { refundId: string }
> = {
  action: refundAction.action,
  permission: refundAction.permission,
  risk: 'CRITICAL',
  resource: (input) => ({ type: 'returns.request', id: input.requestId }),
  event: { type: 'commerce.refund.issued', data: (_input, result) => result },
  execute: () => Promise.resolve({ refundId: 'refund-1' }),
};

function authorizerStub(decisions: { kind: string; reason?: string; approvalId?: string }[]) {
  const calls: unknown[] = [];
  return {
    calls,
    authorize: (_subject: unknown, _action: unknown, approval?: unknown) => {
      calls.push(approval);
      return Promise.resolve(decisions.shift() ?? { kind: 'DENIED', reason: 'unexpected' });
    },
  };
}

function approvalsStub() {
  const requests: ApprovalAction[] = [];
  return {
    requests,
    request: (_context: unknown, action: ApprovalAction) => {
      requests.push(action);
      return Promise.resolve({
        approvalId: 'approval-created',
        status: 'REQUESTED',
        expiresAt: new Date('2026-12-15T00:00:00.000Z'),
        actionDigest: approvalActionDigest(action, requesterId),
        action: action.action,
        permission: action.permission,
        risk: action.risk,
        resourceType: action.resource.type,
        resourceId: action.resource.id,
        requestedBy: requesterId,
      });
    },
  };
}

void test('executor creates a digest-bound approval request and answers 202-style', async () => {
  const { database } = fakeDatabase(() => []);
  const approvals = approvalsStub();
  const executor = new CommandExecutor(
    database,
    authorizerStub([
      { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
      { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
    ]) as never,
    approvals as never,
  );
  await assert.rejects(
    executor.execute(definition, {
      context: tenantContext,
      input: { requestId: 'request-9', amountMinor: 5000 },
      idempotencyKey: 'refund-key-00000001',
    }),
    (error: unknown) => {
      assert.ok(error instanceof ApprovalRequiredError);
      assert.equal(error.status, 202);
      const body = error.responseBody();
      assert.equal(body.approvalId, 'approval-created');
      assert.equal(body.approvalStatus, 'REQUESTED');
      assert.equal(body.action, 'commerce.refund.issue');
      assert.equal(body.requestedBy, requesterId);
      return true;
    },
  );
  // The persisted snapshot binds action/permission/resource/input.
  assert.deepEqual(approvals.requests[0], refundAction);
});

void test('executor replaces an invalid or decider-held approval with a fresh request', async () => {
  for (const secondDecision of [
    { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
    { kind: 'DENIED', reason: 'approval_requester_mismatch' },
    { kind: 'DENIED', reason: 'approval_decider_cannot_execute' },
    { kind: 'DENIED', reason: 'approval_expired' },
  ]) {
    const { database } = fakeDatabase(() => []);
    const approvals = approvalsStub();
    const executor = new CommandExecutor(
      database,
      authorizerStub([
        { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
        secondDecision,
      ]) as never,
      approvals as never,
    );
    await assert.rejects(
      executor.execute(definition, {
        context: tenantContext,
        input: { requestId: 'request-9', amountMinor: 5000 },
        idempotencyKey: 'refund-key-00000002',
        approvalId: '99999999-9999-4999-8999-999999999999',
      }),
      (error: unknown) => error instanceof ApprovalRequiredError,
    );
    assert.equal(approvals.requests.length, 1);
  }
});

void test('requester replay of a completed approved command still returns the stored result', async () => {
  const input = { requestId: 'request-9', amountMinor: 5000 };
  const requestHash = commandRequestFingerprint({
    action: definition.action,
    resource: { type: 'returns.request', id: 'request-9' },
    actorId: requesterId,
    input,
  });
  const { database } = fakeDatabase((query) =>
    query.sql.includes('from platform.idempotency_keys')
      ? [
          {
            request_hash: requestHash,
            state: 'COMPLETED',
            response_status: 200,
            response_body: { refundId: 'refund-1' },
          },
        ]
      : [],
  );
  const approvals = approvalsStub();
  const executor = new CommandExecutor(
    database,
    authorizerStub([{ kind: 'APPROVAL_REQUIRED', reason: 'approval_required' }]) as never,
    approvals as never,
  );
  const result = await executor.execute(definition, {
    context: tenantContext,
    input,
    idempotencyKey: 'refund-key-00000003',
  });
  assert.deepEqual(result, { result: { refundId: 'refund-1' }, status: 200, replayed: true });
  assert.equal(approvals.requests.length, 0);
});

void test('approved execution consumes the approval bound to requester and digest', async () => {
  const input = { requestId: 'request-9', amountMinor: 5000 };
  const requestHash = commandRequestFingerprint({
    action: definition.action,
    resource: { type: 'returns.request', id: 'request-9' },
    actorId: requesterId,
    input,
  });
  const { fake, database } = fakeDatabase((query) => {
    if (query.sql.includes('insert into platform.idempotency_keys')) return [{ id: 'key-1' }];
    if (query.sql.includes('from platform.idempotency_keys')) {
      return [
        {
          request_hash: requestHash,
          state: 'IN_PROGRESS',
          response_status: null,
          response_body: null,
        },
      ];
    }
    if (query.sql.includes("set status = 'EXECUTED'"))
      return [{ id: '11111111-1111-4111-8111-111111111111' }];
    return [];
  });
  const executor = new CommandExecutor(
    database,
    authorizerStub([
      { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
      { kind: 'ALLOWED', approvalId: '11111111-1111-4111-8111-111111111111' },
    ]) as never,
    approvalsStub() as never,
  );
  // findApproval reads the approval row through the fake database; the
  // authorizer stub decides, so an empty row set is fine here.
  const result = await executor.execute(definition, {
    context: tenantContext,
    input,
    idempotencyKey: 'refund-key-00000004',
    approvalId: '11111111-1111-4111-8111-111111111111',
  });
  assert.deepEqual(result, { result: { refundId: 'refund-1' }, status: 200, replayed: false });
  const consume = fake.queries.find((query) => query.sql.includes("set status = 'EXECUTED'"));
  assert.ok(consume);
  assert.match(consume.sql, /requested_by is not distinct from/);
  assert.match(consume.sql, /decided_by is distinct from/);
  assert.ok(consume.parameters.includes(requesterId));
  assert.ok(consume.parameters.includes(approvalActionDigest(refundAction, requesterId)));
});

void test('generated-resource HIGH creates keep a stable approval identity across attempts', async () => {
  const approvals = approvalsStub();
  const attempts = ['invitation-attempt-1', 'invitation-attempt-2'];
  for (const generatedId of attempts) {
    const { database } = fakeDatabase(() => []);
    const executor = new CommandExecutor(
      database,
      authorizerStub([
        { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
        { kind: 'APPROVAL_REQUIRED', reason: 'approval_required' },
      ]) as never,
      approvals as never,
    );
    await assert.rejects(
      executor.execute(
        {
          action: 'identity.organization.invitation.create',
          permission: 'organization.members.invite',
          risk: 'HIGH',
          resource: () => ({ type: 'identity.organization_invitation', id: generatedId }),
          resourceIdentity: 'generated',
          event: { type: 'identity.organization.invitation_created', data: () => ({}) },
          execute: () => Promise.resolve({}),
        },
        {
          context: tenantContext,
          input: { email: 'invitee@example.test', roleIds: ['role-1'] },
          idempotencyKey: 'invite-key-00000001',
        },
      ),
      (error: unknown) => error instanceof ApprovalRequiredError,
    );
  }
  assert.equal(approvals.requests.length, 2);
  const [firstRequest, secondRequest] = approvals.requests;
  assert.ok(firstRequest && secondRequest);
  assert.equal(firstRequest.resource.id, 'generated');
  assert.equal(
    approvalActionDigest(firstRequest, requesterId),
    approvalActionDigest(secondRequest, requesterId),
  );
});
