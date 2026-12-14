import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiToolError, type AiToolGrant } from '@platform/ai-tools';
import { BillingError } from '@platform/billing';
import {
  ApprovalRequiredError,
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase } from '@platform/database';
import {
  AiToolsService,
  type AiToolDomainServices,
  type AiToolPorts,
  type AiToolUsageRecord,
} from './ai-tools.service.js';

const TENANT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TENANT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TICKET_ID = 'aaaaaaaa-0000-0000-0000-000000000902';
const CUSTOMER_ID = 'aaaaaaaa-0000-0000-0000-000000000901';
const ASSIGNEE_ID = 'aaaaaaaa-0000-0000-0000-000000000903';

function context(tenantId: string, permissions: string[]): TenantRequestContext {
  return {
    tenantId,
    actorId: 'aaaaaaaa-0000-0000-0000-000000000999',
    subject: 'member-1',
    requestId: 'request-1',
    correlationId: 'correlation-1',
    actorType: 'USER',
    permissions,
  };
}

const ALL_GRANTS: AiToolGrant[] = [
  { toolId: 'customer.lookup', toolVersion: 1, enabled: true },
  { toolId: 'ticket.assign', toolVersion: 1, enabled: true },
  { toolId: 'ticket.sla_policy.archive', toolVersion: 1, enabled: true },
];

interface Harness {
  service: AiToolsService;
  usage: AiToolUsageRecord[];
  dispatches: { toolId: string; aiContext: TenantRequestContext; key: string }[];
  readEvidence: { found: boolean; tenantId: string }[];
  grantsByTenant: Map<string, AiToolGrant[]>;
}

function harness(overrides: Partial<AiToolPorts> = {}): Harness {
  const usage: AiToolUsageRecord[] = [];
  const dispatches: Harness['dispatches'] = [];
  const readEvidence: Harness['readEvidence'] = [];
  const grantsByTenant = new Map<string, AiToolGrant[]>([
    [TENANT_A, ALL_GRANTS],
    [TENANT_B, []],
  ]);
  const completed = new Map<string, CommandResult<Record<string, unknown>>>();
  const ports: Partial<AiToolPorts> = {
    listGrants: (ctx) => Promise.resolve(grantsByTenant.get(ctx.tenantId) ?? []),
    checkQuota: () => Promise.resolve(),
    recordUsage: (_ctx, record) => {
      // Mirror the usage ledger's on-conflict-do-nothing on the deterministic key.
      if (!usage.some((entry) => entry.idempotencyKey === record.idempotencyKey))
        usage.push(record);
      return Promise.resolve();
    },
    recordReadEvidence: (ctx, input) => {
      readEvidence.push({ found: input.found, tenantId: ctx.tenantId });
      return Promise.resolve();
    },
    dispatchCommand: (tool, aiContext, input, key) => {
      dispatches.push({ toolId: tool.id, aiContext, key });
      const replay = completed.get(key);
      if (replay) return Promise.resolve({ ...replay, replayed: true });
      const result: CommandResult<Record<string, unknown>> = {
        result:
          tool.id === 'ticket.assign'
            ? { ticketId: input.ticketId, assigneeId: input.assigneeId ?? null }
            : tool.id === 'message.send'
              ? { messageId: ASSIGNEE_ID, conversationId: input.conversationId }
              : tool.id === 'order.cancel'
                ? { requestId: input.requestId, state: 'APPLIED' }
                : { slaPolicyId: input.slaPolicyId },
        status: 200,
        replayed: false,
      };
      completed.set(key, result);
      return Promise.resolve(result);
    },
    dispatchRead: (tool, aiContext, input) =>
      Promise.resolve(
        tool.id === 'customer.lookup' &&
          aiContext.tenantId === TENANT_A &&
          input.customerId === CUSTOMER_ID
          ? {
              customerId: CUSTOMER_ID,
              displayName: 'Ada',
              status: 'ACTIVE',
              preferredLanguage: 'ar',
              tags: [],
              primaryContactChannel: 'EMAIL',
              primaryContactValue: 'ada@example.com',
            }
          : undefined,
      ),
    ...overrides,
  };
  const service = new AiToolsService(
    {} as PlatformDatabase,
    {} as CommandExecutor,
    {} as AiToolDomainServices,
    ports,
  );
  return { service, usage, dispatches, readEvidence, grantsByTenant };
}

const RUN_PERMISSIONS = [
  'ai.operators.run',
  'ai.tools.read',
  'tickets.assign',
  'tickets.sla.manage',
  'crm.customers.read',
];

void test('command tool executes as least-privilege AI identity and meters once', async () => {
  const { service, usage, dispatches } = harness();
  const result = await service.execute(
    context(TENANT_A, RUN_PERMISSIONS),
    { toolId: 'ticket.assign', input: { ticketId: TICKET_ID, assigneeId: ASSIGNEE_ID } },
    'caller-key-0000000001',
  );
  assert.equal(result.outcome, 'completed');
  assert.equal(result.replayed, false);
  assert.match(result.traceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.output, { ticketId: TICKET_ID, assigneeId: ASSIGNEE_ID });
  assert.equal(dispatches.length, 1);
  const aiContext = dispatches[0]?.aiContext;
  assert.ok(aiContext);
  assert.equal(aiContext.actorType, 'AI');
  assert.equal(aiContext.actorId, null);
  assert.equal(aiContext.subject, `ai:${TENANT_A}`);
  assert.deepEqual(aiContext.permissions, ['tickets.assign']);
  assert.equal(usage.length, 1);
  assert.equal(usage[0]?.outcome, 'completed');
  assert.equal(usage[0]?.tool.usage.meterKey, 'ai.tool.call');
});

void test('idempotent replay returns stored result without double metering', async () => {
  const { service, usage, dispatches } = harness();
  const call = () =>
    service.execute(
      context(TENANT_A, RUN_PERMISSIONS),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID, assigneeId: ASSIGNEE_ID } },
      'caller-key-0000000002',
    );
  const first = await call();
  const second = await call();
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.output, first.output);
  assert.equal(dispatches[0]?.key, dispatches[1]?.key);
  assert.equal(usage.filter((entry) => entry.outcome === 'completed').length, 1);
});

void test('HIGH tool parks with 202 approval and never completes without approval', async () => {
  let executions = 0;
  const { service, usage } = harness({
    dispatchCommand: (tool, _aiContext, _input, _key, approvalId) => {
      if (!approvalId) {
        return Promise.reject(
          new ApprovalRequiredError({
            approvalId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
            status: 'REQUESTED',
            expiresAt: new Date(Date.now() + 3_600_000),
            actionDigest: 'digest',
            action: tool.commandAction,
            permission: tool.permission,
            risk: 'HIGH',
            resourceType: tool.resourceType,
            resourceId: TICKET_ID,
            requestedBy: `ai:${TENANT_A}`,
          }),
        );
      }
      executions += 1;
      return Promise.resolve({
        result: { slaPolicyId: TICKET_ID },
        status: 200,
        replayed: false,
      });
    },
  });
  await assert.rejects(
    service.execute(
      context(TENANT_A, RUN_PERMISSIONS),
      { toolId: 'ticket.sla_policy.archive', input: { slaPolicyId: TICKET_ID } },
      'caller-key-0000000003',
    ),
    (error: unknown) =>
      error instanceof ApprovalRequiredError && error.approval.status === 'REQUESTED',
  );
  assert.equal(executions, 0);
  assert.deepEqual(
    usage.map((entry) => entry.outcome),
    ['approval_required'],
  );

  const approved = await service.execute(
    context(TENANT_A, RUN_PERMISSIONS),
    { toolId: 'ticket.sla_policy.archive', input: { slaPolicyId: TICKET_ID } },
    'caller-key-0000000003',
    'cccccccc-cccc-cccc-cccc-cccccccccccc',
  );
  assert.equal(approved.outcome, 'completed');
  assert.equal(executions, 1);
  assert.deepEqual(
    usage.map((entry) => entry.outcome),
    ['approval_required', 'completed'],
  );
});

void test('unknown tool, smuggled fields and missing key are rejected before dispatch', async () => {
  const { service, dispatches, usage } = harness();
  await assert.rejects(
    service.execute(
      context(TENANT_A, RUN_PERMISSIONS),
      { toolId: 'shell.exec', input: {} },
      'k'.repeat(20),
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'unknown_tool',
  );
  await assert.rejects(
    service.execute(
      context(TENANT_A, RUN_PERMISSIONS),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID, tenantId: TENANT_B } },
      'caller-key-0000000004',
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'invalid_input',
  );
  await assert.rejects(
    service.execute(
      context(TENANT_A, RUN_PERMISSIONS),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID } },
      undefined,
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'idempotency_key_required',
  );
  assert.equal(dispatches.length, 0);
  assert.equal(usage.length, 0);
});

void test('permission and grant gates fail closed; tenant B grant does not leak to A', async () => {
  const { service, dispatches } = harness();
  // Caller lacks the canonical permission.
  await assert.rejects(
    service.execute(
      context(TENANT_A, ['ai.operators.run']),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID } },
      'caller-key-0000000005',
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'permission_denied',
  );
  // Caller lacks ai.operators.run.
  await assert.rejects(
    service.execute(
      context(TENANT_A, ['tickets.assign']),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID } },
      'caller-key-0000000005',
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'permission_denied',
  );
  // Tenant B has no grants even though tenant A does (tenant isolation).
  await assert.rejects(
    service.execute(
      context(TENANT_B, RUN_PERMISSIONS),
      { toolId: 'ticket.assign', input: { ticketId: TICKET_ID } },
      'caller-key-0000000005',
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'tool_not_granted',
  );
  assert.equal(dispatches.length, 0);
});

void test('catalog is filtered by caller permission and tenant grants', async () => {
  const { service } = harness();
  const catalogA = await service.catalog(context(TENANT_A, RUN_PERMISSIONS));
  assert.deepEqual(catalogA.tools.map((tool) => tool.id).sort(), [
    'customer.lookup',
    'ticket.assign',
    'ticket.sla_policy.archive',
  ]);
  const catalogB = await service.catalog(context(TENANT_B, RUN_PERMISSIONS));
  assert.deepEqual(catalogB.tools, []);
  const limited = await service.catalog(context(TENANT_A, ['ai.tools.read', 'tickets.assign']));
  assert.deepEqual(
    limited.tools.map((tool) => tool.id),
    ['ticket.assign'],
  );
});

void test('read tool is tenant-scoped, audited and redacted', async () => {
  const { service, readEvidence } = harness();
  const result = await service.execute(
    context(TENANT_A, RUN_PERMISSIONS),
    { toolId: 'customer.lookup', input: { customerId: CUSTOMER_ID } },
    undefined,
  );
  assert.ok(result.output);
  assert.equal(result.output.primaryContactValue, '[REDACTED]');
  assert.equal(result.output.displayName, 'Ada');
  assert.deepEqual(readEvidence, [{ found: true, tenantId: TENANT_A }]);

  // Same customer id under another tenant: not found, still audited.
  const other = harness();
  other.grantsByTenant.set(TENANT_B, ALL_GRANTS);
  await assert.rejects(
    other.service.execute(
      context(TENANT_B, RUN_PERMISSIONS),
      { toolId: 'customer.lookup', input: { customerId: CUSTOMER_ID } },
      undefined,
    ),
    /not found in this tenant/,
  );
  assert.deepEqual(other.readEvidence, [{ found: false, tenantId: TENANT_B }]);
});

void test('dry-run simulates with no dispatch and meters the dry-run call', async () => {
  const { service, dispatches, usage } = harness();
  const result = await service.execute(
    context(TENANT_A, RUN_PERMISSIONS),
    {
      toolId: 'ticket.sla_policy.archive',
      input: { slaPolicyId: TICKET_ID },
      dryRun: true,
    },
    undefined,
  );
  assert.equal(result.outcome, 'dry_run');
  assert.ok(result.simulation);
  assert.equal(result.simulation.sideEffects, 'none');
  assert.equal(result.simulation.approvalRequired, true);
  assert.equal(dispatches.length, 0);
  assert.deepEqual(
    usage.map((entry) => entry.outcome),
    ['dry_run'],
  );
});

void test('billing quota hard-stop blocks the call before dispatch or metering', async () => {
  const { service, dispatches, usage } = harness({
    checkQuota: () =>
      Promise.reject(
        new BillingError('quota_exceeded', 'Plan limit reached. Upgrade the plan in Billing.'),
      ),
  });
  await assert.rejects(
    () =>
      service.execute(
        context(TENANT_A, RUN_PERMISSIONS),
        { toolId: 'ticket.assign', input: { ticketId: TICKET_ID, assigneeId: ASSIGNEE_ID } },
        'caller-key-quota-00001',
      ),
    (error: unknown) => error instanceof BillingError && error.code === 'quota_exceeded',
  );
  assert.equal(dispatches.length, 0);
  assert.equal(usage.length, 0);
});

void test('increment 2: message.send grant gate, then dispatch as AI identity', async () => {
  const permissions = [...RUN_PERMISSIONS, 'messaging.conversations.reply'];
  const input = { conversationId: TICKET_ID, body: 'Your order is on its way' };
  // No tenant grant yet: fail closed, nothing dispatched.
  const ungranted = harness();
  await assert.rejects(
    ungranted.service.execute(
      context(TENANT_A, permissions),
      { toolId: 'message.send', input },
      'caller-key-message-001',
    ),
    (error: unknown) => error instanceof AiToolError && error.code === 'tool_not_granted',
  );
  assert.equal(ungranted.dispatches.length, 0);

  const granted = harness();
  granted.grantsByTenant.set(TENANT_A, [
    ...ALL_GRANTS,
    { toolId: 'message.send', toolVersion: 1, enabled: true },
  ]);
  const result = await granted.service.execute(
    context(TENANT_A, permissions),
    { toolId: 'message.send', input },
    'caller-key-message-001',
  );
  assert.equal(result.commandAction, 'messaging.conversation.reply');
  assert.deepEqual(result.output, { messageId: ASSIGNEE_ID, conversationId: TICKET_ID });
  assert.deepEqual(granted.dispatches[0]?.aiContext.permissions, ['messaging.conversations.reply']);
});

void test('increment 2: HIGH order.cancel parks without approval, executes after', async () => {
  let executions = 0;
  const { service, usage, grantsByTenant } = harness({
    dispatchCommand: (_tool, _aiContext, input, _key, approvalId) => {
      if (!approvalId)
        return Promise.reject(
          new ApprovalRequiredError({
            approvalId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
            status: 'REQUESTED',
            expiresAt: new Date(Date.now() + 3_600_000),
            actionDigest: 'digest',
            action: 'commerce.order.cancellation.review',
            permission: 'commerce.orders.cancel',
            risk: 'HIGH',
            resourceType: 'commerce.order',
            resourceId: TICKET_ID,
            requestedBy: `ai:${TENANT_A}`,
          }),
        );
      executions += 1;
      return Promise.resolve({
        result: { requestId: input.requestId, state: 'APPLIED' },
        status: 200,
        replayed: false,
      });
    },
  });
  grantsByTenant.set(TENANT_A, [
    ...ALL_GRANTS,
    { toolId: 'order.cancel', toolVersion: 1, enabled: true },
  ]);
  const permissions = [...RUN_PERMISSIONS, 'commerce.orders.cancel'];
  const input = { storeId: CUSTOMER_ID, orderId: TICKET_ID, requestId: ASSIGNEE_ID };
  await assert.rejects(
    service.execute(
      context(TENANT_A, permissions),
      { toolId: 'order.cancel', input },
      'caller-key-cancel-0001',
    ),
    (error: unknown) => error instanceof ApprovalRequiredError,
  );
  assert.equal(executions, 0);
  const approved = await service.execute(
    context(TENANT_A, permissions),
    { toolId: 'order.cancel', input },
    'caller-key-cancel-0001',
    'cccccccc-cccc-cccc-cccc-cccccccccccc',
  );
  assert.deepEqual(approved.output, { requestId: ASSIGNEE_ID, state: 'APPLIED' });
  assert.equal(executions, 1);
  assert.deepEqual(
    usage.map((entry) => entry.outcome),
    ['approval_required', 'completed'],
  );
});
