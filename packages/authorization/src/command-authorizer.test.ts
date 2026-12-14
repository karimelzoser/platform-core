import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalActionDigest } from '@platform/contracts';
import { CommandAuthorizer } from './command-authorizer.js';

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const action = {
  action: 'orders.cancel',
  permission: 'orders.cancel',
  risk: 'HIGH' as const,
  resource: { type: 'order', id: 'order-1', tenantId },
  input: { reason: 'customer_request' },
};
const subject = {
  id: 'user-1',
  tenantId,
  permissions: ['orders.cancel'],
  authenticated: true as const,
};
const authorizer = new CommandAuthorizer(
  {
    decide: () =>
      Promise.resolve({
        allow: false,
        requires_approval: true,
        reason: 'approval_required',
        policy_version: 'test',
      }),
  },
  () => new Date('2026-09-25T00:00:00.000Z'),
);

void test('requires approval for high-risk commands and binds its exact action', async () => {
  assert.deepEqual(await authorizer.authorize(subject, action), {
    kind: 'APPROVAL_REQUIRED',
    reason: 'approval_required',
  });
  assert.deepEqual(
    await authorizer.authorize(subject, action, {
      id: 'approval-1',
      actionDigest: approvalActionDigest(action, subject.id),
      status: 'APPROVED',
      expiresAt: new Date('2026-09-26T00:00:00.000Z'),
      requestedBy: subject.id,
      decidedBy: 'approver-1',
    }),
    { kind: 'ALLOWED', approvalId: 'approval-1' },
  );
  assert.deepEqual(
    await authorizer.authorize(
      subject,
      { ...action, input: { reason: 'fraud' } },
      {
        id: 'approval-1',
        actionDigest: approvalActionDigest(action, subject.id),
        status: 'APPROVED',
        expiresAt: new Date('2026-09-26T00:00:00.000Z'),
        requestedBy: subject.id,
        decidedBy: 'approver-1',
      },
    ),
    { kind: 'DENIED', reason: 'approval_digest_mismatch' },
  );
  assert.deepEqual(
    await authorizer.authorize(subject, action, {
      id: 'approval-requested',
      actionDigest: approvalActionDigest(action, subject.id),
      status: 'REQUESTED',
      expiresAt: new Date('2026-09-26T00:00:00.000Z'),
      requestedBy: subject.id,
      decidedBy: 'approver-1',
    }),
    { kind: 'DENIED', reason: 'approval_not_approved' },
  );
  assert.deepEqual(
    await authorizer.authorize(subject, action, {
      id: 'approval-expired',
      actionDigest: approvalActionDigest(action, subject.id),
      status: 'APPROVED',
      expiresAt: new Date('2026-09-24T00:00:00.000Z'),
      requestedBy: subject.id,
      decidedBy: 'approver-1',
    }),
    { kind: 'DENIED', reason: 'approval_expired' },
  );
});

void test('changing a coerced offer expiry cannot reuse an approved action', async () => {
  const original = { ...action, input: { expiresAt: new Date('2026-10-12T10:00:00.000Z') } };
  const approval = {
    id: 'approval-date-bound',
    actionDigest: approvalActionDigest(original, subject.id),
    status: 'APPROVED' as const,
    expiresAt: new Date('2026-10-20T00:00:00.000Z'),
    requestedBy: subject.id,
    decidedBy: 'approver-1',
  };
  assert.deepEqual(await authorizer.authorize(subject, original, approval), {
    kind: 'ALLOWED',
    approvalId: approval.id,
  });
  assert.deepEqual(
    await authorizer.authorize(
      subject,
      { ...original, input: { expiresAt: new Date('2026-10-13T10:00:00.000Z') } },
      approval,
    ),
    { kind: 'DENIED', reason: 'approval_digest_mismatch' },
  );
});

void test('only the requester may execute; co-requester and decider are blocked', async () => {
  const approved = {
    id: 'approval-bound',
    actionDigest: approvalActionDigest(action, subject.id),
    status: 'APPROVED' as const,
    expiresAt: new Date('2026-09-26T00:00:00.000Z'),
    requestedBy: subject.id,
    decidedBy: 'approver-1',
  };
  // The decider presenting the approval they approved cannot execute it.
  assert.deepEqual(await authorizer.authorize({ ...subject, id: 'approver-1' }, action, approved), {
    kind: 'DENIED',
    reason: 'approval_requester_mismatch',
  });
  // A co-requester who wanted the same action cannot execute the
  // requester's approval either.
  assert.deepEqual(await authorizer.authorize({ ...subject, id: 'user-2' }, action, approved), {
    kind: 'DENIED',
    reason: 'approval_requester_mismatch',
  });
  // Even if a row somehow records the requester as its own decider,
  // execution is refused.
  assert.deepEqual(
    await authorizer.authorize(subject, action, { ...approved, decidedBy: subject.id }),
    { kind: 'DENIED', reason: 'approval_decider_cannot_execute' },
  );
  // An approval with no recorded requester is never executable.
  assert.deepEqual(
    await authorizer.authorize(subject, action, { ...approved, requestedBy: null }),
    { kind: 'DENIED', reason: 'approval_requester_mismatch' },
  );
  // The requester with a distinct decider is allowed.
  assert.deepEqual(await authorizer.authorize(subject, action, approved), {
    kind: 'ALLOWED',
    approvalId: 'approval-bound',
  });
});

void test('adversarial: cross-tenant resource and missing permission deny before OPA', async () => {
  let opaCalls = 0;
  const counting = new CommandAuthorizer({
    decide: () => {
      opaCalls += 1;
      return Promise.resolve({
        allow: true,
        requires_approval: false,
        reason: 'authorized',
        policy_version: 'test',
      });
    },
  });
  assert.deepEqual(
    await counting.authorize(subject, {
      ...action,
      resource: { ...action.resource, tenantId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
    }),
    { kind: 'DENIED', reason: 'tenant_mismatch' },
  );
  assert.deepEqual(await counting.authorize({ ...subject, permissions: [] }, action), {
    kind: 'DENIED',
    reason: 'permission_missing',
  });
  assert.equal(opaCalls, 0);
});

void test('adversarial: allow+requires_approval never skips the approval gate', async () => {
  const contradictory = new CommandAuthorizer(
    {
      decide: () =>
        Promise.resolve({
          allow: true,
          requires_approval: true,
          reason: 'approval_required',
          policy_version: 'test',
        }),
    },
    () => new Date('2026-09-25T00:00:00.000Z'),
  );
  assert.deepEqual(await contradictory.authorize(subject, action), {
    kind: 'APPROVAL_REQUIRED',
    reason: 'approval_required',
  });
});
