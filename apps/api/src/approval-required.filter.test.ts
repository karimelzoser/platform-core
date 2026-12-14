import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalRequiredError } from '@platform/command-execution';
import { ApprovalRequiredFilter } from './approval-required.filter.js';
import { IdentityController } from './identity.controller.js';
import { ReturnsController } from './returns.controller.js';

/**
 * API-level request -> 202 path without a database: the domain service is
 * stubbed to raise the executor's typed approval outcome (as CommandExecutor
 * does after persisting the request), and the controller + global filter
 * must surface HTTP 202 carrying the approvalId instead of a conflict.
 */
function approvalRequired(action: string, permission: string, risk: 'HIGH' | 'CRITICAL') {
  return new ApprovalRequiredError({
    approvalId: 'approval-202',
    status: 'REQUESTED',
    expiresAt: new Date('2026-12-15T00:00:00.000Z'),
    actionDigest: 'a'.repeat(64),
    action,
    permission,
    risk,
    resourceType: 'returns.request',
    resourceId: 'request-9',
    requestedBy: '11111111-1111-4111-8111-111111111111',
  });
}

function captureFilter(error: ApprovalRequiredError): { status: number; body: unknown } {
  let captured: { status: number; body: unknown } | undefined;
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        status: (code: number) => ({
          send: (body: unknown) => {
            captured = { status: code, body };
          },
        }),
      }),
    }),
  };
  new ApprovalRequiredFilter().catch(error, host as never);
  assert.ok(captured);
  return captured;
}

const context = {
  tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  actorId: '11111111-1111-4111-8111-111111111111',
  subject: 'subject-1',
  requestId: 'request-1',
  correlationId: 'correlation-1',
  actorType: 'USER',
  permissions: ['commerce.refunds.issue', 'organization.members.manage'],
};

void test('returns refund without approval answers 202 with the approvalId', async () => {
  const authentication = { resolve: () => Promise.resolve(context) };
  const returns = {
    issueRefund: () =>
      Promise.reject(
        approvalRequired('commerce.refund.issue', 'commerce.refunds.issue', 'CRITICAL'),
      ),
  };
  const controller = new ReturnsController(authentication as never, returns as never);
  const error = await controller
    .issueRefund(
      'request-9',
      Buffer.from(JSON.stringify({ amountMinor: 5000 })),
      'Bearer token',
      context.tenantId,
      'correlation-1',
      'refund-key-00000001',
      undefined,
    )
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  assert.ok(error instanceof ApprovalRequiredError);
  const response = captureFilter(error);
  assert.equal(response.status, 202);
  assert.deepEqual(
    {
      approvalId: (response.body as { approvalId: string }).approvalId,
      approvalStatus: (response.body as { approvalStatus: string }).approvalStatus,
      action: (response.body as { action: string }).action,
    },
    {
      approvalId: 'approval-202',
      approvalStatus: 'REQUESTED',
      action: 'commerce.refund.issue',
    },
  );
});

void test('identity role change without approval answers 202 with the approvalId', async () => {
  const authentication = { resolve: () => Promise.resolve(context) };
  const identity = {
    setMemberRoles: () =>
      Promise.reject(
        approvalRequired(
          'identity.organization.member.roles.update',
          'organization.members.manage',
          'HIGH',
        ),
      ),
  };
  const controller = new IdentityController(authentication as never, identity as never);
  const error = await controller
    .updateMemberRoles(
      'membership-1',
      { roleIds: ['role-1'] },
      'Bearer token',
      context.tenantId,
      'correlation-1',
      'roles-key-000000001',
      undefined,
    )
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  assert.ok(error instanceof ApprovalRequiredError);
  const response = captureFilter(error);
  assert.equal(response.status, 202);
  assert.equal((response.body as { approvalId: string }).approvalId, 'approval-202');
});
