/**
 * Builder-lite form → declarative automation definition. The form covers one
 * trigger, up to two conditions (all must match), an optional wait, and one
 * allowlisted action. Anything richer is edited as a draft through the API;
 * the API validates every definition against the catalogs either way, so
 * this builder can never smuggle in an unknown trigger, field or action.
 */

export interface BuilderCondition {
  field: string;
  operator: string;
  value: string;
}

export interface BuilderInput {
  triggerEventType: string;
  conditions: BuilderCondition[];
  waitMinutes: number;
  actionKey: string;
  /** Event field carrying the target id, e.g. event.ticketId. */
  targetField: string;
  assigneeId: string;
  slaPolicyId: string;
  score: string;
  grade: string;
  leadStatus: string;
  disqualificationReason: string;
}

type Binding =
  | { source: 'literal'; value: string | number | null }
  | { source: 'field'; field: string };

function literalOrNull(value: string): Binding {
  return { source: 'literal', value: value.trim() === '' ? null : value.trim() };
}

function actionInputs(input: BuilderInput): Record<string, Binding> {
  const target: Binding = { source: 'field', field: input.targetField };
  switch (input.actionKey) {
    case 'tickets.record.assign':
      return { ticketId: target, assigneeId: literalOrNull(input.assigneeId) };
    case 'tickets.record.resolve':
      return { ticketId: target };
    case 'messaging.conversation.assign':
      return { conversationId: target, assigneeId: literalOrNull(input.assigneeId) };
    case 'messaging.conversation.close':
      return { conversationId: target };
    case 'sales.lead.qualify': {
      const inputs: Record<string, Binding> = {
        leadId: target,
        score: { source: 'literal', value: Number(input.score) },
        grade: { source: 'literal', value: input.grade },
        status: { source: 'literal', value: input.leadStatus },
      };
      if (input.disqualificationReason.trim() !== '') {
        inputs['disqualificationReason'] = {
          source: 'literal',
          value: input.disqualificationReason.trim(),
        };
      }
      return inputs;
    }
    case 'tickets.sla_policy.archive':
      return { slaPolicyId: { source: 'literal', value: input.slaPolicyId.trim() } };
    default:
      // Unknown keys are passed through so API validation rejects them with a
      // plain error instead of the builder silently dropping the action.
      return {};
  }
}

function conditionValue(raw: string): string | number | boolean {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  const numeric = Number(value);
  return value !== '' && Number.isFinite(numeric) ? numeric : value;
}

export function buildAutomationDefinition(input: BuilderInput): Record<string, unknown> {
  const actionStep = {
    kind: 'action',
    action: input.actionKey,
    inputs: actionInputs(input),
  };
  const steps: Record<string, unknown>[] =
    input.waitMinutes > 0
      ? [{ kind: 'wait', durationMinutes: input.waitMinutes }, actionStep]
      : [actionStep];
  const conditions = input.conditions.filter((condition) => condition.field.trim() !== '');
  if (conditions.length === 0) {
    return { trigger: { eventType: input.triggerEventType }, steps };
  }
  const leaves = conditions.map((condition) => ({
    field: condition.field,
    operator: condition.operator,
    ...(condition.operator === 'is_set' || condition.operator === 'is_empty'
      ? {}
      : { value: conditionValue(condition.value) }),
  }));
  return {
    trigger: { eventType: input.triggerEventType },
    steps: [
      {
        kind: 'condition',
        condition: leaves.length === 1 ? leaves[0] : { all: leaves },
        then: steps,
        else: [],
      },
    ],
  };
}
