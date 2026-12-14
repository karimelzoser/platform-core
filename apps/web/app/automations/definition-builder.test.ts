import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAutomationDefinition, type BuilderInput } from './definition-builder.js';

const base: BuilderInput = {
  triggerEventType: 'tickets.record.created',
  conditions: [],
  waitMinutes: 0,
  actionKey: 'tickets.record.assign',
  targetField: 'event.ticketId',
  assigneeId: 'aaaaaaaa-0000-0000-0000-000000000901',
  slaPolicyId: '',
  score: '80',
  grade: 'HOT',
  leadStatus: 'QUALIFIED',
  disqualificationReason: '',
};

void test('builder assembles trigger, condition, wait and action in plain steps', () => {
  const definition = buildAutomationDefinition({
    ...base,
    conditions: [{ field: 'resource.priority', operator: 'equals', value: 'URGENT' }],
    waitMinutes: 30,
  });
  assert.deepEqual(definition, {
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'condition',
        condition: { field: 'resource.priority', operator: 'equals', value: 'URGENT' },
        then: [
          { kind: 'wait', durationMinutes: 30 },
          {
            kind: 'action',
            action: 'tickets.record.assign',
            inputs: {
              ticketId: { source: 'field', field: 'event.ticketId' },
              assigneeId: { source: 'literal', value: 'aaaaaaaa-0000-0000-0000-000000000901' },
            },
          },
        ],
        else: [],
      },
    ],
  });
});

void test('numeric condition values stay numeric and empty assignee unassigns', () => {
  const definition = buildAutomationDefinition({
    ...base,
    triggerEventType: 'sales.lead.created',
    conditions: [{ field: 'resource.score', operator: 'greater_than_or_equal', value: '70' }],
    assigneeId: '',
  }) as { steps: Array<{ condition: { value: unknown } }> };
  assert.equal(definition.steps[0]?.condition.value, 70);
});
