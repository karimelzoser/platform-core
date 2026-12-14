import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automationAction } from '@platform/automation';
import {
  ApprovalRequiredError,
  type CommandExecutor,
  type TenantRequestContext,
} from '@platform/command-execution';
import { automationCommandDefinition, executeAutomationAction } from './automation-actions.js';

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ticketId = 'aaaaaaaa-0000-0000-0000-000000000901';
const runId = 'aaaaaaaa-0000-0000-0000-000000000902';

const context: TenantRequestContext = {
  tenantId,
  actorId: null,
  subject: 'automation:aaaaaaaa-0000-0000-0000-000000000903',
  requestId: 'automation:test',
  correlationId: 'automation:test',
  actorType: 'SERVICE',
  permissions: ['automation.workflows.execute', 'tickets.assign', 'tickets.sla.manage'],
};

void test('every allowlisted action maps to a canonical command with matching identity', () => {
  const samples: Record<string, Record<string, unknown>> = {
    'tickets.record.assign': { ticketId, assigneeId: ticketId },
    'tickets.record.resolve': { ticketId },
    'messaging.conversation.assign': { conversationId: ticketId, assigneeId: ticketId },
    'messaging.conversation.close': { conversationId: ticketId },
    'sales.lead.qualify': { leadId: ticketId, score: 80, grade: 'HOT', status: 'QUALIFIED' },
    'tickets.sla_policy.archive': { slaPolicyId: ticketId },
  };
  for (const [key, inputs] of Object.entries(samples)) {
    const action = automationAction(key);
    assert.ok(action, key);
    const { definition } = automationCommandDefinition(action, inputs, tenantId);
    assert.equal(definition.action, action.key);
    assert.equal(definition.permission, action.permission);
    assert.equal(definition.risk, action.risk);
  }
});

void test('a non-allowlisted action never reaches the command executor', async () => {
  let executed = false;
  const commands = {
    execute: () => {
      executed = true;
      return Promise.reject(new Error('must not execute'));
    },
  } as unknown as CommandExecutor;
  await assert.rejects(
    executeAutomationAction({
      commands,
      context,
      actionKey: 'http.post',
      inputs: { url: 'https://example.invalid' },
      runId,
      stepKey: 'steps.0',
    }),
    /not allowlisted/,
  );
  assert.equal(executed, false);
});

void test('HIGH action approval requirement becomes a parked outcome, not an execution', async () => {
  const approvalId = 'aaaaaaaa-0000-0000-0000-000000000904';
  const seen: Array<{ approvalId?: string; idempotencyKey: string }> = [];
  const commands = {
    execute: (_definition: unknown, request: { approvalId?: string; idempotencyKey: string }) => {
      seen.push(request);
      if (!request.approvalId) {
        return Promise.reject(
          new ApprovalRequiredError({
            approvalId,
            status: 'REQUESTED',
            action: 'tickets.sla_policy.archive',
            permission: 'tickets.sla.manage',
            risk: 'HIGH',
            resourceType: 'ticket_sla_policy',
            resourceId: ticketId,
            requestedBy: context.subject,
            actionDigest: 'a'.repeat(64),
            expiresAt: new Date('2026-12-15T00:00:00.000Z'),
          }),
        );
      }
      return Promise.resolve({
        result: { slaPolicyId: ticketId },
        status: 200,
        replayed: false,
      });
    },
  } as unknown as CommandExecutor;

  const parked = await executeAutomationAction({
    commands,
    context,
    actionKey: 'tickets.sla_policy.archive',
    inputs: { slaPolicyId: ticketId },
    runId,
    stepKey: 'steps.0',
  });
  assert.deepEqual(parked, { kind: 'approval_required', approvalId });

  const completed = await executeAutomationAction({
    commands,
    context,
    actionKey: 'tickets.sla_policy.archive',
    inputs: { slaPolicyId: ticketId },
    runId,
    stepKey: 'steps.0',
    approvalId,
  });
  assert.equal(completed.kind, 'completed');
  // Same step, same idempotency key across the approval park/resume.
  assert.equal(seen[0]?.idempotencyKey, seen[1]?.idempotencyKey);
  assert.equal(seen[1]?.approvalId, approvalId);
});

void test('invalid action inputs fail before execution', async () => {
  const commands = {
    execute: () => Promise.reject(new Error('must not execute')),
  } as unknown as CommandExecutor;
  await assert.rejects(
    executeAutomationAction({
      commands,
      context,
      actionKey: 'sales.lead.qualify',
      inputs: { leadId: ticketId, score: 140, grade: 'HOT', status: 'QUALIFIED' },
      runId,
      stepKey: 'steps.0',
    }),
  );
});
