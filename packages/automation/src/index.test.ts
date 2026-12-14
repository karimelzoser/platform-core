import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceAutomationRun,
  automationDefinitionPermissions,
  evaluateAutomationCondition,
  initialAutomationRunState,
  validateAutomationDefinition,
  type AutomationActionOutcome,
  type AutomationDefinition,
  type AutomationStepEvidence,
} from './index.js';

const ticketId = 'aaaaaaaa-0000-0000-0000-000000000901';
const assigneeId = 'aaaaaaaa-0000-0000-0000-000000000902';

function validDefinition(): AutomationDefinition {
  return {
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'condition',
        condition: { field: 'resource.priority', operator: 'equals', value: 'URGENT' },
        then: [
          {
            kind: 'action',
            action: 'tickets.record.assign',
            inputs: {
              ticketId: { source: 'field', field: 'event.ticketId' },
              assigneeId: { source: 'literal', value: assigneeId },
            },
          },
        ],
        else: [{ kind: 'wait', durationMinutes: 60 }],
      },
    ],
  };
}

void test('a catalog-conformant definition validates clean', () => {
  const { definition, errors } = validateAutomationDefinition(validDefinition());
  assert.deepEqual(errors, []);
  assert.ok(definition);
  assert.deepEqual(automationDefinitionPermissions(definition), [
    'automation.workflows.execute',
    'tickets.assign',
  ]);
});

void test('unknown trigger, action and field are rejected with plain errors', () => {
  const badTrigger = validateAutomationDefinition({
    trigger: { eventType: 'http.request.received' },
    steps: [{ kind: 'wait', durationMinutes: 5 }],
  });
  assert.match(badTrigger.errors.join('\n'), /unknown trigger "http\.request\.received"/);

  const badAction = validateAutomationDefinition({
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'action', action: 'shell.exec', inputs: {} }],
  });
  assert.match(badAction.errors.join('\n'), /unknown action "shell\.exec"/);
  assert.match(badAction.errors.join('\n'), /Allowed actions:/);

  const badField = validateAutomationDefinition({
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'condition',
        condition: { field: 'resource.secret', operator: 'equals', value: 'x' },
        then: [{ kind: 'wait', durationMinutes: 5 }],
        else: [],
      },
    ],
  });
  assert.match(badField.errors.join('\n'), /unknown field "resource\.secret"/);
});

void test('type, value-set and input errors are plain and specific', () => {
  const { errors } = validateAutomationDefinition({
    trigger: { eventType: 'sales.lead.created' },
    steps: [
      {
        kind: 'condition',
        condition: { field: 'resource.score', operator: 'greater_than', value: 'high' },
        then: [
          {
            kind: 'action',
            action: 'sales.lead.qualify',
            inputs: {
              leadId: { source: 'field', field: 'event.leadId' },
              score: { source: 'literal', value: 140 },
              grade: { source: 'literal', value: 'SCORCHING' },
              status: { source: 'literal', value: 'DISQUALIFIED' },
            },
          },
        ],
        else: [],
      },
    ],
  });
  const joined = errors.join('\n');
  assert.match(joined, /"resource\.score" is a number field/);
  assert.match(joined, /input "score" must be at most 100/);
  assert.match(joined, /"SCORCHING" is not a known value for input "grade"/);
  assert.match(joined, /disqualifying a lead needs a disqualification reason/);
});

void test('arbitrary code step kinds do not parse as definitions', () => {
  const { definition, errors } = validateAutomationDefinition({
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'javascript', code: 'process.exit(1)' }],
  });
  assert.equal(definition, null);
  assert.ok(errors.length > 0);
});

void test('condition evaluation covers groups, numbers, text and emptiness', () => {
  const context = {
    event: { ticketId, source: 'whatsapp-campaign' },
    resource: { status: 'OPEN', priority: 'URGENT', score: 80, assignedTo: null },
  };
  assert.equal(
    evaluateAutomationCondition(
      { field: 'resource.priority', operator: 'equals', value: 'URGENT' },
      context,
    ),
    true,
  );
  assert.equal(
    evaluateAutomationCondition(
      { field: 'resource.score', operator: 'greater_than_or_equal', value: 80 },
      context,
    ),
    true,
  );
  assert.equal(
    evaluateAutomationCondition(
      { field: 'event.source', operator: 'contains', value: 'whatsapp' },
      context,
    ),
    true,
  );
  assert.equal(
    evaluateAutomationCondition({ field: 'resource.assignedTo', operator: 'is_empty' }, context),
    true,
  );
  assert.equal(
    evaluateAutomationCondition(
      {
        all: [
          { field: 'resource.status', operator: 'equals', value: 'OPEN' },
          { any: [{ field: 'resource.score', operator: 'less_than', value: 10 }] },
        ],
      },
      context,
    ),
    false,
  );
});

interface RecordedCall {
  action: string;
  inputs: Record<string, unknown>;
  stepKey: string;
  approvalId?: string;
}

function harness(outcomes: AutomationActionOutcome[]) {
  const calls: RecordedCall[] = [];
  const evidence: AutomationStepEvidence[] = [];
  let cursor = 0;
  return {
    calls,
    evidence,
    ports: {
      executeAction: (input: {
        action: { key: string };
        inputs: Record<string, unknown>;
        stepKey: string;
        approvalId?: string;
      }): Promise<AutomationActionOutcome> => {
        calls.push({
          action: input.action.key,
          inputs: input.inputs,
          stepKey: input.stepKey,
          ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        });
        const outcome = outcomes[cursor];
        cursor += 1;
        if (!outcome) throw new Error('unexpected action execution');
        return Promise.resolve(outcome);
      },
      recordStep: (step: AutomationStepEvidence): Promise<void> => {
        evidence.push(step);
        return Promise.resolve();
      },
      now: () => new Date('2026-12-14T00:00:00.000Z'),
    },
  };
}

void test('engine branches, resolves field inputs and records evidence', async () => {
  const definition = validDefinition();
  const state = initialAutomationRunState(definition);
  const { calls, evidence, ports } = harness([{ kind: 'completed', result: { ticketId } }]);
  const result = await advanceAutomationRun(
    state,
    { event: { ticketId }, resource: { status: 'OPEN', priority: 'URGENT' } },
    ports,
  );
  assert.deepEqual(result, { kind: 'completed' });
  assert.deepEqual(calls, [
    {
      action: 'tickets.record.assign',
      inputs: { ticketId, assigneeId },
      stepKey: 'steps.0.then.0',
    },
  ]);
  assert.deepEqual(
    evidence.map((step) => `${step.stepKey}:${step.outcome}`),
    ['steps.0:matched', 'steps.0.then.0:completed'],
  );
});

void test('engine parks on a wait and resumes after it', async () => {
  const definition = validDefinition();
  const state = initialAutomationRunState(definition);
  const { evidence, ports } = harness([]);
  const context = { event: { ticketId }, resource: { status: 'OPEN', priority: 'LOW' } };
  const parked = await advanceAutomationRun(state, context, ports);
  assert.deepEqual(parked, {
    kind: 'waiting',
    resumeAt: new Date('2026-12-14T01:00:00.000Z'),
  });
  const resumed = await advanceAutomationRun(state, context, ports);
  assert.deepEqual(resumed, { kind: 'completed' });
  assert.deepEqual(
    evidence.map((step) => step.outcome),
    ['not_matched', 'waiting'],
  );
});

void test('HIGH action parks for approval and replays the same step with the approval id', async () => {
  const definition: AutomationDefinition = {
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'action',
        action: 'tickets.sla_policy.archive',
        inputs: { slaPolicyId: { source: 'literal', value: assigneeId } },
      },
    ],
  };
  const state = initialAutomationRunState(definition);
  const approvalId = 'aaaaaaaa-0000-0000-0000-000000000903';
  const { calls, evidence, ports } = harness([
    { kind: 'approval_required', approvalId },
    { kind: 'completed', result: { slaPolicyId: assigneeId } },
  ]);
  const context = { event: { ticketId }, resource: {} };
  const parked = await advanceAutomationRun(state, context, ports);
  assert.deepEqual(parked, { kind: 'waiting_approval', approvalId });
  assert.equal(state.approvalId, approvalId);
  const resumed = await advanceAutomationRun(state, context, ports);
  assert.deepEqual(resumed, { kind: 'completed' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.stepKey, calls[1]?.stepKey);
  assert.equal(calls[1]?.approvalId, approvalId);
  assert.deepEqual(
    evidence.map((step) => step.outcome),
    ['approval_required', 'completed'],
  );
});

void test('engine refuses a non-allowlisted action even if a stored definition contains one', async () => {
  const definition = {
    trigger: { eventType: 'tickets.record.created' },
    steps: [{ kind: 'action', action: 'http.post', inputs: {} }],
  } as unknown as AutomationDefinition;
  const state = initialAutomationRunState(definition);
  const { calls, ports } = harness([]);
  const result = await advanceAutomationRun(state, { event: {}, resource: {} }, ports);
  assert.equal(result.kind, 'failed');
  assert.equal(calls.length, 0);
});
