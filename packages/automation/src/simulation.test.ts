import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceAutomationRun,
  initialAutomationRunState,
  simulateAutomationRun,
  type AutomationDefinition,
  type AutomationStepEvidence,
} from './index.js';

const ticketId = 'aaaaaaaa-0000-0000-0000-000000000901';
const assigneeId = 'aaaaaaaa-0000-0000-0000-000000000902';
const slaPolicyId = 'aaaaaaaa-0000-0000-0000-000000000903';

function branchingDefinition(): AutomationDefinition {
  return {
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'condition',
        condition: { field: 'resource.priority', operator: 'equals', value: 'URGENT' },
        then: [
          { kind: 'wait', durationMinutes: 60 },
          {
            kind: 'action',
            action: 'tickets.record.assign',
            inputs: {
              ticketId: { source: 'field', field: 'event.ticketId' },
              assigneeId: { source: 'literal', value: assigneeId },
            },
          },
          {
            kind: 'action',
            action: 'tickets.sla_policy.archive',
            inputs: { slaPolicyId: { source: 'literal', value: slaPolicyId } },
          },
        ],
        else: [
          {
            kind: 'action',
            action: 'tickets.record.resolve',
            inputs: { ticketId: { source: 'field', field: 'event.ticketId' } },
          },
        ],
      },
    ],
  };
}

void test('test-run traces branch, wait, action and approval park in plain words', async () => {
  const result = await simulateAutomationRun({
    definition: branchingDefinition(),
    values: { 'event.ticketId': ticketId, 'resource.priority': 'URGENT' },
  });
  assert.equal(result.valid, true);
  assert.equal(result.outcome, 'completed');
  assert.equal(result.sideEffects, 'none');
  assert.deepEqual(
    result.trace.map((step) => `${step.stepKey}:${step.outcome}`),
    [
      'trigger:test_event',
      'steps.0:matched',
      'steps.0.then.0:waiting',
      'steps.0.then.1:completed',
      'steps.0.then.2:approval_required',
      'steps.0.then.2:completed',
    ],
  );
  assert.match(
    result.trace[1]?.plain ?? '',
    /Ticket priority is URGENT \(test value: URGENT\) — yes/,
  );
  assert.match(result.trace[2]?.plain ?? '', /Would wait 1 hour/);
  assert.match(result.trace[3]?.plain ?? '', /Would run: Assign a ticket/);
  assert.match(result.trace[4]?.plain ?? '', /Would pause here for approval/);
  assert.equal(result.approvalParks.length, 1);
  assert.equal(result.waits.length, 1);
  assert.deepEqual(
    result.wouldExecute.map((entry) => [entry.action, entry.approvalRequired]),
    [
      ['tickets.record.assign', false],
      ['tickets.sla_policy.archive', true],
    ],
  );
  assert.equal(result.wouldExecute[0]?.resourceId, ticketId);
  assert.match(result.summary, /pause for approval 1 time/);
});

void test('test-run follows the else branch and is deterministic', async () => {
  const input = {
    definition: branchingDefinition(),
    values: { 'event.ticketId': ticketId, 'resource.priority': 'LOW' },
  };
  const first = await simulateAutomationRun(input);
  const second = await simulateAutomationRun(input);
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.wouldExecute.map((entry) => entry.action),
    ['tickets.record.resolve'],
  );
  assert.match(first.trace[1]?.plain ?? '', /— no, so the "else" steps run/);
});

void test('simulation trace matches the runtime engine for the same inputs', async () => {
  // Shared-semantics proof: drive advanceAutomationRun directly the way the
  // worker does (park on wait, park on approval, resume) and require the
  // same step keys/outcomes and the same executed actions/inputs.
  const definition = branchingDefinition();
  const context = { event: { ticketId }, resource: { priority: 'URGENT' } };
  const evidence: AutomationStepEvidence[] = [];
  const executed: { action: string; inputs: Record<string, unknown>; stepKey: string }[] = [];
  const state = initialAutomationRunState(definition);
  let now = new Date('2026-01-01T00:00:00.000Z');
  for (let advance = 0; advance < 10; advance += 1) {
    const result = await advanceAutomationRun(state, context, {
      executeAction: (call) => {
        if (call.action.risk === 'HIGH' && !call.approvalId) {
          return Promise.resolve({ kind: 'approval_required', approvalId: slaPolicyId });
        }
        executed.push({ action: call.action.key, inputs: call.inputs, stepKey: call.stepKey });
        return Promise.resolve({ kind: 'completed', result: {} });
      },
      recordStep: (step) => {
        evidence.push(step);
        return Promise.resolve();
      },
      now: () => now,
    });
    if (result.kind === 'completed') break;
    if (result.kind === 'waiting') now = result.resumeAt;
  }

  const simulation = await simulateAutomationRun({
    definition,
    values: { 'event.ticketId': ticketId, 'resource.priority': 'URGENT' },
  });
  assert.deepEqual(
    simulation.trace
      .filter((step) => step.kind !== 'trigger')
      .map((step) => `${step.stepKey}:${step.outcome}`),
    evidence.map((step) => `${step.stepKey}:${step.outcome}`),
  );
  assert.deepEqual(
    simulation.wouldExecute.map((entry) => ({
      action: entry.action,
      inputs: entry.inputs,
      stepKey: entry.stepKey,
    })),
    executed,
  );
});

void test('invalid definitions and bad test values never reach the engine', async () => {
  const badDefinition = await simulateAutomationRun({
    definition: {
      trigger: { eventType: 'tickets.record.created' },
      steps: [{ kind: 'action', action: 'shell.exec', inputs: {} }],
    },
    values: {},
  });
  assert.equal(badDefinition.valid, false);
  assert.equal(badDefinition.outcome, 'invalid');
  assert.deepEqual(badDefinition.trace, []);
  assert.deepEqual(badDefinition.wouldExecute, []);

  const unknownField = await simulateAutomationRun({
    definition: branchingDefinition(),
    values: { 'resource.secret': 'x' },
  });
  assert.equal(unknownField.outcome, 'invalid');
  assert.match(unknownField.errors.join('\n'), /not a field of "tickets\.record\.created"/);

  const wrongType = await simulateAutomationRun({
    definition: {
      trigger: { eventType: 'sales.lead.created' },
      steps: [{ kind: 'wait', durationMinutes: 5 }],
    },
    values: { 'resource.score': 'high' },
  });
  assert.match(wrongType.errors.join('\n'), /must be a number/);

  const badEnum = await simulateAutomationRun({
    definition: branchingDefinition(),
    values: { 'resource.priority': 'WHENEVER' },
  });
  assert.match(badEnum.errors.join('\n'), /must be one of: LOW, NORMAL, HIGH, URGENT/);
});

void test('missing test values warn, and an unusable action input fails like runtime', async () => {
  const result = await simulateAutomationRun({
    definition: branchingDefinition(),
    values: { 'resource.priority': 'URGENT' },
  });
  assert.equal(result.outcome, 'failed');
  assert.match(result.warnings.join('\n'), /No test value for "Ticket id"/);
  assert.match(result.failure ?? '', /needs input "ticketId"/);
  assert.deepEqual(result.wouldExecute, []);
  assert.match(result.summary, /would stop/);

  const notAnId = await simulateAutomationRun({
    definition: branchingDefinition(),
    values: { 'event.ticketId': 'ticket-1', 'resource.priority': 'LOW' },
  });
  assert.equal(notAnId.outcome, 'failed');
  assert.match(notAnId.failure ?? '', /must be a record id/);
});
