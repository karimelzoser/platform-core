import { z } from 'zod';

/**
 * Automation Studio foundation (workstream 4, first increment).
 *
 * A published automation is a safe declarative definition: one canonical
 * domain-event trigger, typed conditions over the event payload and a
 * referenced-resource snapshot, branches, duration waits, and actions drawn
 * only from the allowlisted canonical-command catalog below. There is no
 * arbitrary JavaScript/Python/SQL/raw-HTTP step kind, and validation rejects
 * anything outside the catalogs with plain errors before a version can be
 * published.
 *
 * This package owns the definition contract, catalogs, validation, condition
 * evaluation and the resumable run engine. Persistence, the NATS consumer and
 * the CommandExecutor-backed action port live in the worker; the API owns
 * draft/publish/enable commands. Every action still executes through the
 * canonical command path (RBAC/OPA/approval/idempotency/audit/outbox) with a
 * per-tenant automation service identity — this package never executes a
 * domain mutation itself.
 */

export const automationRiskSchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type AutomationRisk = z.infer<typeof automationRiskSchema>;

export type AutomationFieldType = 'string' | 'number' | 'boolean';

export interface AutomationField {
  /** Dotted path: `event.<key>` (payload) or `resource.<key>` (snapshot). */
  name: string;
  label: string;
  type: AutomationFieldType;
  /** Closed value set for string fields, when the domain has one. */
  values?: readonly string[];
}

export interface AutomationTrigger {
  eventType: string;
  label: string;
  resourceType: string;
  fields: readonly AutomationField[];
}

/**
 * Canonical triggers: only event types an implemented producer already emits
 * to the transactional outbox (docs/EVENT_CATALOG.md). `event.*` fields are
 * keys of the emitted payload; `resource.*` fields come from the snapshot the
 * runtime loads for the event's referenced resource at run creation.
 */
export const AUTOMATION_TRIGGERS: readonly AutomationTrigger[] = [
  {
    eventType: 'tickets.record.created',
    label: 'A ticket is created',
    resourceType: 'ticket',
    fields: [
      { name: 'event.ticketId', label: 'Ticket id', type: 'string' },
      {
        name: 'resource.status',
        label: 'Ticket status',
        type: 'string',
        values: ['OPEN', 'PENDING', 'RESOLVED', 'CLOSED'],
      },
      {
        name: 'resource.priority',
        label: 'Ticket priority',
        type: 'string',
        values: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
      },
      { name: 'resource.assignedTo', label: 'Ticket assignee id', type: 'string' },
    ],
  },
  {
    eventType: 'tickets.record.assigned',
    label: 'A ticket is assigned',
    resourceType: 'ticket',
    fields: [
      { name: 'event.ticketId', label: 'Ticket id', type: 'string' },
      { name: 'event.assigneeId', label: 'New assignee id', type: 'string' },
      {
        name: 'resource.status',
        label: 'Ticket status',
        type: 'string',
        values: ['OPEN', 'PENDING', 'RESOLVED', 'CLOSED'],
      },
      {
        name: 'resource.priority',
        label: 'Ticket priority',
        type: 'string',
        values: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
      },
    ],
  },
  {
    eventType: 'sales.lead.created',
    label: 'A sales lead is created',
    resourceType: 'sales.lead',
    fields: [
      { name: 'event.leadId', label: 'Lead id', type: 'string' },
      { name: 'event.customerId', label: 'Customer id', type: 'string' },
      { name: 'event.source', label: 'Lead source', type: 'string' },
      {
        name: 'resource.status',
        label: 'Lead status',
        type: 'string',
        values: ['NEW', 'QUALIFYING', 'QUALIFIED', 'DISQUALIFIED', 'CONVERTED'],
      },
      { name: 'resource.score', label: 'Lead score', type: 'number' },
      {
        name: 'resource.qualificationGrade',
        label: 'Lead grade',
        type: 'string',
        values: ['UNKNOWN', 'COLD', 'WARM', 'HOT'],
      },
    ],
  },
  {
    eventType: 'sales.lead.qualification_updated',
    label: 'A sales lead qualification changes',
    resourceType: 'sales.lead',
    fields: [
      { name: 'event.leadId', label: 'Lead id', type: 'string' },
      {
        name: 'event.status',
        label: 'New lead status',
        type: 'string',
        values: ['QUALIFYING', 'QUALIFIED', 'DISQUALIFIED'],
      },
      { name: 'event.score', label: 'New lead score', type: 'number' },
      { name: 'resource.score', label: 'Lead score', type: 'number' },
      {
        name: 'resource.qualificationGrade',
        label: 'Lead grade',
        type: 'string',
        values: ['UNKNOWN', 'COLD', 'WARM', 'HOT'],
      },
    ],
  },
  {
    eventType: 'messaging.conversation.assigned',
    label: 'A conversation is assigned',
    resourceType: 'messaging.conversation',
    fields: [
      { name: 'event.conversationId', label: 'Conversation id', type: 'string' },
      { name: 'event.assigneeId', label: 'New assignee id', type: 'string' },
      {
        name: 'resource.status',
        label: 'Conversation status',
        type: 'string',
        values: ['OPEN', 'PENDING', 'CLOSED'],
      },
      {
        name: 'resource.channel',
        label: 'Conversation channel',
        type: 'string',
        values: ['EMAIL', 'WHATSAPP', 'INSTAGRAM', 'MESSENGER', 'WEB_CHAT', 'API'],
      },
      {
        name: 'resource.mode',
        label: 'Conversation mode',
        type: 'string',
        values: ['AI', 'COPILOT', 'HUMAN', 'PAUSED'],
      },
    ],
  },
  {
    eventType: 'campaigns.campaign.scheduled',
    label: 'A campaign is scheduled',
    resourceType: 'campaigns.campaign',
    fields: [
      { name: 'event.campaignId', label: 'Campaign id', type: 'string' },
      { name: 'event.runId', label: 'Campaign run id', type: 'string' },
      { name: 'event.totalRecipients', label: 'Total recipients', type: 'number' },
      { name: 'event.eligibleRecipients', label: 'Eligible recipients', type: 'number' },
      {
        name: 'resource.status',
        label: 'Campaign status',
        type: 'string',
        values: ['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'],
      },
      {
        name: 'resource.channel',
        label: 'Campaign channel',
        type: 'string',
        values: ['EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM'],
      },
    ],
  },
] as const;

export function automationTrigger(eventType: string): AutomationTrigger | undefined {
  return AUTOMATION_TRIGGERS.find((trigger) => trigger.eventType === eventType);
}

export interface AutomationActionInput {
  name: string;
  label: string;
  type: AutomationFieldType;
  required: boolean;
  values?: readonly string[];
  /** Inclusive numeric bounds, mirroring the canonical command input schema. */
  min?: number;
  max?: number;
}

export interface AutomationAction {
  /** Allowlist key used in definitions; also the canonical command action. */
  key: string;
  label: string;
  /** Canonical permission the automation service identity must hold. */
  permission: string;
  /** Canonical command risk. HIGH/CRITICAL always go through approval. */
  risk: AutomationRisk;
  resourceType: string;
  /** Input that carries the target resource id. */
  resourceInput: string;
  inputs: readonly AutomationActionInput[];
}

/**
 * Allowlisted canonical commands. Each entry mirrors the action, permission
 * and risk of the existing domain command exactly; the worker maps the key to
 * a CommandExecutor definition with the same identity, so OPA, approval,
 * idempotency, audit and outbox behave identically to a human invocation.
 * Adding an action means adding its canonical mapping in the worker too —
 * a definition can never name a command that is not listed here.
 */
export const AUTOMATION_ACTIONS: readonly AutomationAction[] = [
  {
    key: 'tickets.record.assign',
    label: 'Assign a ticket',
    permission: 'tickets.assign',
    risk: 'LOW',
    resourceType: 'ticket',
    resourceInput: 'ticketId',
    inputs: [
      { name: 'ticketId', label: 'Ticket id', type: 'string', required: true },
      {
        name: 'assigneeId',
        label: 'Assignee user id (empty to unassign)',
        type: 'string',
        required: false,
      },
    ],
  },
  {
    key: 'tickets.record.resolve',
    label: 'Resolve a ticket',
    permission: 'tickets.close',
    risk: 'MEDIUM',
    resourceType: 'ticket',
    resourceInput: 'ticketId',
    inputs: [{ name: 'ticketId', label: 'Ticket id', type: 'string', required: true }],
  },
  {
    key: 'messaging.conversation.assign',
    label: 'Assign a conversation',
    permission: 'messaging.conversations.assign',
    risk: 'LOW',
    resourceType: 'messaging.conversation',
    resourceInput: 'conversationId',
    inputs: [
      { name: 'conversationId', label: 'Conversation id', type: 'string', required: true },
      { name: 'assigneeId', label: 'Assignee user id', type: 'string', required: true },
    ],
  },
  {
    key: 'messaging.conversation.close',
    label: 'Close a conversation',
    permission: 'messaging.conversations.close',
    risk: 'MEDIUM',
    resourceType: 'messaging.conversation',
    resourceInput: 'conversationId',
    inputs: [{ name: 'conversationId', label: 'Conversation id', type: 'string', required: true }],
  },
  {
    key: 'sales.lead.qualify',
    label: 'Qualify a sales lead',
    permission: 'sales.leads.update',
    risk: 'MEDIUM',
    resourceType: 'sales.lead',
    resourceInput: 'leadId',
    inputs: [
      { name: 'leadId', label: 'Lead id', type: 'string', required: true },
      { name: 'score', label: 'Score (0-100)', type: 'number', required: true, min: 0, max: 100 },
      {
        name: 'grade',
        label: 'Grade',
        type: 'string',
        required: true,
        values: ['UNKNOWN', 'COLD', 'WARM', 'HOT'],
      },
      {
        name: 'status',
        label: 'Status',
        type: 'string',
        required: true,
        values: ['QUALIFYING', 'QUALIFIED', 'DISQUALIFIED'],
      },
      {
        name: 'disqualificationReason',
        label: 'Disqualification reason',
        type: 'string',
        required: false,
      },
    ],
  },
  {
    // The one HIGH-risk entry in this increment: it proves the approval path.
    // The runtime never bypasses it — CommandExecutor persists a digest-bound
    // approval request for the automation service identity and the run waits
    // until a second person decides it.
    key: 'tickets.sla_policy.archive',
    label: 'Archive a ticket SLA policy (needs approval)',
    permission: 'tickets.sla.manage',
    risk: 'HIGH',
    resourceType: 'ticket_sla_policy',
    resourceInput: 'slaPolicyId',
    inputs: [{ name: 'slaPolicyId', label: 'SLA policy id', type: 'string', required: true }],
  },
] as const;

export function automationAction(key: string): AutomationAction | undefined {
  return AUTOMATION_ACTIONS.find((action) => action.key === key);
}

export const automationOperatorSchema = z.enum([
  'equals',
  'not_equals',
  'greater_than',
  'greater_than_or_equal',
  'less_than',
  'less_than_or_equal',
  'contains',
  'is_set',
  'is_empty',
]);
export type AutomationOperator = z.infer<typeof automationOperatorSchema>;

const conditionValueSchema = z.union([z.string().max(500), z.number(), z.boolean()]);

export type AutomationCondition =
  | { all: AutomationCondition[] }
  | { any: AutomationCondition[] }
  | { field: string; operator: AutomationOperator; value?: string | number | boolean | undefined };

export const automationConditionSchema: z.ZodType<AutomationCondition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(automationConditionSchema).min(1).max(10) }).strict(),
    z.object({ any: z.array(automationConditionSchema).min(1).max(10) }).strict(),
    z
      .object({
        field: z.string().min(1).max(120),
        operator: automationOperatorSchema,
        value: conditionValueSchema.optional(),
      })
      .strict(),
  ]),
);

export const automationInputBindingSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('literal'), value: conditionValueSchema.nullable() }).strict(),
  z.object({ source: z.literal('field'), field: z.string().min(1).max(120) }).strict(),
]);
export type AutomationInputBinding = z.infer<typeof automationInputBindingSchema>;

export type AutomationStep =
  | {
      kind: 'condition';
      condition: AutomationCondition;
      then: AutomationStep[];
      else: AutomationStep[];
    }
  | { kind: 'wait'; durationMinutes: number }
  | { kind: 'action'; action: string; inputs: Record<string, AutomationInputBinding> };

export const automationStepSchema: z.ZodType<AutomationStep> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('condition'),
        condition: automationConditionSchema,
        then: z.array(automationStepSchema).max(20),
        else: z.array(automationStepSchema).max(20),
      })
      .strict(),
    z
      .object({
        kind: z.literal('wait'),
        durationMinutes: z.number().int().min(1).max(43_200),
      })
      .strict(),
    z
      .object({
        kind: z.literal('action'),
        action: z.string().min(1).max(160),
        inputs: z.record(z.string().min(1).max(80), automationInputBindingSchema),
      })
      .strict(),
  ]),
);

export const automationDefinitionSchema = z
  .object({
    trigger: z.object({ eventType: z.string().min(1).max(160) }).strict(),
    steps: z.array(automationStepSchema).min(1).max(20),
  })
  .strict();
export type AutomationDefinition = z.infer<typeof automationDefinitionSchema>;

export const AUTOMATION_MAX_STEPS = 20;
export const AUTOMATION_MAX_DEPTH = 3;

function countSteps(steps: readonly AutomationStep[]): number {
  let total = 0;
  for (const step of steps) {
    total += 1;
    if (step.kind === 'condition') total += countSteps(step.then) + countSteps(step.else);
  }
  return total;
}

function validateCondition(
  condition: AutomationCondition,
  trigger: AutomationTrigger,
  errors: string[],
  path: string,
): void {
  if ('all' in condition || 'any' in condition) {
    const group = 'all' in condition ? condition.all : condition.any;
    group.forEach((child, index) => {
      validateCondition(child, trigger, errors, `${path}.${String(index)}`);
    });
    return;
  }
  const field = trigger.fields.find((candidate) => candidate.name === condition.field);
  if (!field) {
    errors.push(
      `${path}: unknown field "${condition.field}" for trigger "${trigger.eventType}". ` +
        `Known fields: ${trigger.fields.map((candidate) => candidate.name).join(', ')}.`,
    );
    return;
  }
  const needsValue = condition.operator !== 'is_set' && condition.operator !== 'is_empty';
  if (needsValue && condition.value === undefined) {
    errors.push(
      `${path}: operator "${condition.operator}" needs a value to compare "${field.name}" with.`,
    );
    return;
  }
  if (!needsValue && condition.value !== undefined) {
    errors.push(`${path}: operator "${condition.operator}" does not take a value.`);
    return;
  }
  if (condition.value === undefined) return;
  if (typeof condition.value !== field.type) {
    errors.push(
      `${path}: "${field.name}" is a ${field.type} field, but the comparison value is a ${typeof condition.value}.`,
    );
    return;
  }
  if (
    (condition.operator === 'greater_than' ||
      condition.operator === 'greater_than_or_equal' ||
      condition.operator === 'less_than' ||
      condition.operator === 'less_than_or_equal') &&
    field.type !== 'number'
  ) {
    errors.push(
      `${path}: operator "${condition.operator}" only works on number fields, not "${field.name}".`,
    );
  }
  if (condition.operator === 'contains' && field.type !== 'string') {
    errors.push(`${path}: operator "contains" only works on text fields, not "${field.name}".`);
  }
  if (
    field.values &&
    typeof condition.value === 'string' &&
    !field.values.includes(condition.value)
  ) {
    errors.push(
      `${path}: "${condition.value}" is not a known value for "${field.name}". Known values: ${field.values.join(', ')}.`,
    );
  }
}

function validateSteps(
  steps: readonly AutomationStep[],
  trigger: AutomationTrigger,
  errors: string[],
  path: string,
  depth: number,
): void {
  if (depth > AUTOMATION_MAX_DEPTH) {
    errors.push(`${path}: branches may nest at most ${String(AUTOMATION_MAX_DEPTH)} levels deep.`);
    return;
  }
  steps.forEach((step, index) => {
    const stepPath = `${path}.${String(index)}`;
    if (step.kind === 'wait') return;
    if (step.kind === 'condition') {
      validateCondition(step.condition, trigger, errors, `${stepPath}.condition`);
      if (step.then.length === 0 && step.else.length === 0) {
        errors.push(`${stepPath}: a condition step needs at least one step in "then" or "else".`);
      }
      validateSteps(step.then, trigger, errors, `${stepPath}.then`, depth + 1);
      validateSteps(step.else, trigger, errors, `${stepPath}.else`, depth + 1);
      return;
    }
    const action = automationAction(step.action);
    if (!action) {
      errors.push(
        `${stepPath}: unknown action "${step.action}". Allowed actions: ${AUTOMATION_ACTIONS.map((candidate) => candidate.key).join(', ')}.`,
      );
      return;
    }
    for (const inputName of Object.keys(step.inputs)) {
      if (!action.inputs.some((input) => input.name === inputName)) {
        errors.push(
          `${stepPath}: action "${action.key}" has no input "${inputName}". Known inputs: ${action.inputs.map((input) => input.name).join(', ')}.`,
        );
      }
    }
    for (const input of action.inputs) {
      const binding = step.inputs[input.name];
      if (!binding) {
        if (input.required)
          errors.push(`${stepPath}: action "${action.key}" needs input "${input.name}".`);
        continue;
      }
      if (binding.source === 'field') {
        const field = trigger.fields.find((candidate) => candidate.name === binding.field);
        if (!field) {
          errors.push(
            `${stepPath}: input "${input.name}" reads unknown field "${binding.field}" for trigger "${trigger.eventType}".`,
          );
        } else if (field.type !== input.type) {
          errors.push(
            `${stepPath}: input "${input.name}" is a ${input.type}, but field "${field.name}" is a ${field.type}.`,
          );
        }
        continue;
      }
      if (binding.value === null) {
        if (input.required) {
          errors.push(`${stepPath}: input "${input.name}" is required and cannot be empty.`);
        }
        continue;
      }
      if (typeof binding.value !== input.type) {
        errors.push(
          `${stepPath}: input "${input.name}" is a ${input.type}, but the given value is a ${typeof binding.value}.`,
        );
        continue;
      }
      if (
        input.values &&
        typeof binding.value === 'string' &&
        !input.values.includes(binding.value)
      ) {
        errors.push(
          `${stepPath}: "${binding.value}" is not a known value for input "${input.name}". Known values: ${input.values.join(', ')}.`,
        );
      }
      if (input.type === 'number' && typeof binding.value === 'number') {
        if (input.min !== undefined && binding.value < input.min) {
          errors.push(`${stepPath}: input "${input.name}" must be at least ${String(input.min)}.`);
        }
        if (input.max !== undefined && binding.value > input.max) {
          errors.push(`${stepPath}: input "${input.name}" must be at most ${String(input.max)}.`);
        }
      }
    }
    // Cross-field rule mirrored from the canonical sales.lead.qualify command.
    if (action.key === 'sales.lead.qualify') {
      const status = step.inputs['status'];
      const reason = step.inputs['disqualificationReason'];
      if (
        status?.source === 'literal' &&
        status.value === 'DISQUALIFIED' &&
        (!reason || (reason.source === 'literal' && !reason.value))
      ) {
        errors.push(`${stepPath}: disqualifying a lead needs a disqualification reason.`);
      }
    }
  });
}

/**
 * Validates an untrusted definition value. Returns the parsed definition and
 * plain, user-readable errors; `definition` is null when the shape itself is
 * not a definition at all. A definition with errors must never be published.
 */
function definitionDepthExceeds(value: unknown, maxDepth: number): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || current.value === null || typeof current.value !== 'object') continue;
    if (current.depth > maxDepth) return true;
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
  return false;
}

export function validateAutomationDefinition(value: unknown): {
  definition: AutomationDefinition | null;
  errors: string[];
} {
  // The step/condition schemas are recursive; bound nesting iteratively
  // before zod recurses so a deeply nested definition cannot overflow.
  if (definitionDepthExceeds(value, 32)) {
    return { definition: null, errors: ['definition: nested too deeply'] };
  }
  const parsed = automationDefinitionSchema.safeParse(value);
  if (!parsed.success) {
    return {
      definition: null,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'definition'}: ${issue.message}`,
      ),
    };
  }
  const definition = parsed.data;
  const errors: string[] = [];
  const trigger = automationTrigger(definition.trigger.eventType);
  if (!trigger) {
    errors.push(
      `trigger: unknown trigger "${definition.trigger.eventType}". Known triggers: ${AUTOMATION_TRIGGERS.map((candidate) => candidate.eventType).join(', ')}.`,
    );
    return { definition, errors };
  }
  if (countSteps(definition.steps) > AUTOMATION_MAX_STEPS) {
    errors.push(
      `steps: an automation may contain at most ${String(AUTOMATION_MAX_STEPS)} steps in total.`,
    );
  }
  validateSteps(definition.steps, trigger, errors, 'steps', 1);
  return { definition, errors };
}

/** Permissions the automation service identity needs for a definition. */
export function automationDefinitionPermissions(definition: AutomationDefinition): string[] {
  const permissions = new Set<string>(['automation.workflows.execute']);
  const visit = (steps: readonly AutomationStep[]): void => {
    for (const step of steps) {
      if (step.kind === 'action') {
        const action = automationAction(step.action);
        if (action) permissions.add(action.permission);
      }
      if (step.kind === 'condition') {
        visit(step.then);
        visit(step.else);
      }
    }
  };
  visit(definition.steps);
  return [...permissions].sort();
}

export interface AutomationContext {
  event: Record<string, unknown>;
  resource: Record<string, unknown>;
}

export function automationFieldValue(context: AutomationContext, field: string): unknown {
  const [scope, ...rest] = field.split('.');
  const key = rest.join('.');
  // Own properties only: 'event.__proto__' / 'event.constructor' must never
  // resolve through the prototype chain into action inputs or conditions.
  if (scope === 'event')
    return Object.prototype.hasOwnProperty.call(context.event, key)
      ? context.event[key]
      : undefined;
  if (scope === 'resource')
    return Object.prototype.hasOwnProperty.call(context.resource, key)
      ? context.resource[key]
      : undefined;
  return undefined;
}

export function evaluateAutomationCondition(
  condition: AutomationCondition,
  context: AutomationContext,
): boolean {
  if ('all' in condition)
    return condition.all.every((child) => evaluateAutomationCondition(child, context));
  if ('any' in condition)
    return condition.any.some((child) => evaluateAutomationCondition(child, context));
  const actual = automationFieldValue(context, condition.field);
  const isSet = actual !== undefined && actual !== null && actual !== '';
  switch (condition.operator) {
    case 'is_set':
      return isSet;
    case 'is_empty':
      return !isSet;
    case 'equals':
      return actual === condition.value;
    case 'not_equals':
      return actual !== condition.value;
    case 'contains':
      return (
        typeof actual === 'string' &&
        typeof condition.value === 'string' &&
        actual.includes(condition.value)
      );
    case 'greater_than':
      return (
        typeof actual === 'number' &&
        typeof condition.value === 'number' &&
        actual > condition.value
      );
    case 'greater_than_or_equal':
      return (
        typeof actual === 'number' &&
        typeof condition.value === 'number' &&
        actual >= condition.value
      );
    case 'less_than':
      return (
        typeof actual === 'number' &&
        typeof condition.value === 'number' &&
        actual < condition.value
      );
    case 'less_than_or_equal':
      return (
        typeof actual === 'number' &&
        typeof condition.value === 'number' &&
        actual <= condition.value
      );
  }
}

/** Resolves an action step's inputs against the run context. */
export function resolveAutomationInputs(
  step: Extract<AutomationStep, { kind: 'action' }>,
  context: AutomationContext,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [name, binding] of Object.entries(step.inputs)) {
    // Publish validation already rejects unknown input names; this is
    // defense in depth so a stored definition can never set the resolved
    // object's prototype and smuggle inherited fields into a command.
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    resolved[name] =
      binding.source === 'literal' ? binding.value : automationFieldValue(context, binding.field);
  }
  return resolved;
}

/**
 * Resumable run state. `frames` is the program counter: a stack of step
 * lists with the next index to execute, addressed by path (`0.then.2`) so
 * step evidence and per-step idempotency keys stay stable across resumes.
 * The worker persists this verbatim on the run row between due-step claims.
 */
export interface AutomationRunFrame {
  path: string;
  steps: AutomationStep[];
  index: number;
}

export interface AutomationRunState {
  frames: AutomationRunFrame[];
  /** Approval the current action step is waiting on, when parked. */
  approvalId?: string;
}

export function initialAutomationRunState(definition: AutomationDefinition): AutomationRunState {
  return { frames: [{ path: 'steps', steps: definition.steps, index: 0 }] };
}

export interface AutomationStepEvidence {
  stepKey: string;
  kind: AutomationStep['kind'];
  outcome: 'matched' | 'not_matched' | 'waiting' | 'completed' | 'approval_required' | 'failed';
  detail: Record<string, unknown>;
}

export type AutomationActionOutcome =
  | { kind: 'completed'; result: Record<string, unknown> }
  | { kind: 'approval_required'; approvalId: string };

export interface AutomationEnginePorts {
  /**
   * Executes one allowlisted action through the canonical command path.
   * Must throw for a non-allowlisted key (defense in depth: the engine also
   * checks) and return `approval_required` instead of executing when the
   * command needs a decided approval that was not supplied.
   */
  executeAction(input: {
    action: AutomationAction;
    inputs: Record<string, unknown>;
    stepKey: string;
    approvalId?: string;
  }): Promise<AutomationActionOutcome>;
  recordStep(evidence: AutomationStepEvidence): Promise<void>;
  now(): Date;
}

export type AutomationAdvanceResult =
  | { kind: 'completed' }
  | { kind: 'waiting'; resumeAt: Date }
  | { kind: 'waiting_approval'; approvalId: string }
  | { kind: 'failed'; error: string };

/**
 * Advances a run until it completes, parks on a wait/approval, or fails.
 * Mutates `state` in place; the caller persists it after every advance, so a
 * crash between advances replays at most the current step — and action steps
 * carry a stable per-step idempotency key, so the replay cannot duplicate
 * the canonical command.
 */
export async function advanceAutomationRun(
  state: AutomationRunState,
  context: AutomationContext,
  ports: AutomationEnginePorts,
): Promise<AutomationAdvanceResult> {
  for (;;) {
    const frame = state.frames[state.frames.length - 1];
    if (!frame) return { kind: 'completed' };
    const step = frame.steps[frame.index];
    if (!step) {
      state.frames.pop();
      continue;
    }
    const stepKey = `${frame.path}.${String(frame.index)}`;
    if (step.kind === 'wait') {
      frame.index += 1;
      const resumeAt = new Date(ports.now().getTime() + step.durationMinutes * 60_000);
      await ports.recordStep({
        stepKey,
        kind: 'wait',
        outcome: 'waiting',
        detail: { durationMinutes: step.durationMinutes, resumeAt: resumeAt.toISOString() },
      });
      return { kind: 'waiting', resumeAt };
    }
    if (step.kind === 'condition') {
      const matched = evaluateAutomationCondition(step.condition, context);
      frame.index += 1;
      await ports.recordStep({
        stepKey,
        kind: 'condition',
        outcome: matched ? 'matched' : 'not_matched',
        detail: { branch: matched ? 'then' : 'else' },
      });
      const branch = matched ? step.then : step.else;
      if (branch.length > 0) {
        state.frames.push({
          path: `${stepKey}.${matched ? 'then' : 'else'}`,
          steps: branch,
          index: 0,
        });
      }
      continue;
    }
    const action = automationAction(step.action);
    if (!action) {
      const error = `Action "${step.action}" is not allowlisted and was not executed.`;
      await ports.recordStep({ stepKey, kind: 'action', outcome: 'failed', detail: { error } });
      return { kind: 'failed', error };
    }
    const inputs = resolveAutomationInputs(step, context);
    let outcome: AutomationActionOutcome;
    try {
      outcome = await ports.executeAction({
        action,
        inputs,
        stepKey,
        ...(state.approvalId ? { approvalId: state.approvalId } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Action execution failed';
      await ports.recordStep({
        stepKey,
        kind: 'action',
        outcome: 'failed',
        detail: { action: action.key, error: message },
      });
      return { kind: 'failed', error: message };
    }
    if (outcome.kind === 'approval_required') {
      state.approvalId = outcome.approvalId;
      await ports.recordStep({
        stepKey,
        kind: 'action',
        outcome: 'approval_required',
        detail: { action: action.key, approvalId: outcome.approvalId },
      });
      return { kind: 'waiting_approval', approvalId: outcome.approvalId };
    }
    delete state.approvalId;
    frame.index += 1;
    await ports.recordStep({
      stepKey,
      kind: 'action',
      outcome: 'completed',
      detail: { action: action.key, result: outcome.result },
    });
  }
}

/**
 * Side-effect-free test-run (workstream 6). Simulation drives the exact same
 * engine as the worker runtime (`advanceAutomationRun`, same validation,
 * condition evaluation and input resolution) with mock ports: the action
 * port records what WOULD execute instead of calling the canonical command
 * path, waits advance a virtual clock instead of parking a durable run, and
 * a HIGH/CRITICAL action parks at the same approval point the runtime would
 * — the trace then continues under the stated assumption that a second
 * person approves, so the rest of the path is visible. Nothing is persisted,
 * no message is sent and no command executes; the caller decides whether to
 * keep the returned trace as evidence. Same definition + same test values +
 * same virtual start time always produce the same trace.
 */

export const AUTOMATION_SIMULATION_DEFAULT_NOW = '2026-01-01T00:00:00.000Z';

export interface AutomationSimulationTraceStep {
  sequence: number;
  stepKey: string;
  kind: 'trigger' | AutomationStep['kind'];
  outcome: string;
  /** Plain-words line a non-technical operator can read top to bottom. */
  plain: string;
  detail: Record<string, unknown>;
}

export interface AutomationWouldExecute {
  stepKey: string;
  action: string;
  label: string;
  permission: string;
  risk: AutomationRisk;
  resourceType: string;
  resourceId: string | null;
  inputs: Record<string, unknown>;
  /** True when the runtime would park for approval before this action. */
  approvalRequired: boolean;
}

export interface AutomationSimulationResult {
  simulation: true;
  sideEffects: 'none';
  valid: boolean;
  errors: string[];
  warnings: string[];
  trigger: { eventType: string; label: string } | null;
  /** Synthetic context the engine evaluated, split event/resource. */
  context: AutomationContext;
  trace: AutomationSimulationTraceStep[];
  wouldExecute: AutomationWouldExecute[];
  approvalParks: { stepKey: string; action: string; label: string; plain: string }[];
  waits: { stepKey: string; durationMinutes: number; plain: string }[];
  outcome: 'completed' | 'failed' | 'invalid';
  failure: string | null;
  assumptions: string[];
  summary: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function plainScalar(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'empty';
  if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 80)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return 'set';
}

function plainDuration(durationMinutes: number): string {
  if (durationMinutes < 60)
    return `${String(durationMinutes)} minute${durationMinutes === 1 ? '' : 's'}`;
  if (durationMinutes % 1440 === 0) {
    const days = durationMinutes / 1440;
    return `${String(days)} day${days === 1 ? '' : 's'}`;
  }
  if (durationMinutes % 60 === 0) {
    const hours = durationMinutes / 60;
    return `${String(hours)} hour${hours === 1 ? '' : 's'}`;
  }
  return `${String(durationMinutes)} minutes`;
}

const OPERATOR_PLAIN: Record<AutomationOperator, string> = {
  equals: 'is',
  not_equals: 'is not',
  greater_than: 'is greater than',
  greater_than_or_equal: 'is at least',
  less_than: 'is less than',
  less_than_or_equal: 'is at most',
  contains: 'contains',
  is_set: 'is set',
  is_empty: 'is empty',
};

function describeCondition(
  condition: AutomationCondition,
  trigger: AutomationTrigger,
  context: AutomationContext,
): string {
  if ('all' in condition) {
    return condition.all.map((child) => describeCondition(child, trigger, context)).join(' AND ');
  }
  if ('any' in condition) {
    return condition.any.map((child) => describeCondition(child, trigger, context)).join(' OR ');
  }
  const field = trigger.fields.find((candidate) => candidate.name === condition.field);
  const label = field?.label ?? condition.field;
  const actual = plainScalar(automationFieldValue(context, condition.field));
  const comparison =
    condition.value === undefined
      ? `${label} ${OPERATOR_PLAIN[condition.operator]}`
      : `${label} ${OPERATOR_PLAIN[condition.operator]} ${plainScalar(condition.value)}`;
  return `${comparison} (test value: ${actual})`;
}

function referencedFields(steps: readonly AutomationStep[], into: Set<string>): void {
  const visitCondition = (condition: AutomationCondition): void => {
    if ('all' in condition) condition.all.forEach(visitCondition);
    else if ('any' in condition) condition.any.forEach(visitCondition);
    else into.add(condition.field);
  };
  for (const step of steps) {
    if (step.kind === 'condition') {
      visitCondition(step.condition);
      referencedFields(step.then, into);
      referencedFields(step.else, into);
    }
    if (step.kind === 'action') {
      for (const binding of Object.values(step.inputs)) {
        if (binding.source === 'field') into.add(binding.field);
      }
    }
  }
}

/**
 * Validates synthetic test values against the trigger's typed catalog fields
 * and splits them into the engine context. Unknown fields, wrong types and
 * values outside a field's closed set are plain errors — a test event can
 * never smuggle a field the runtime snapshot would not carry.
 */
export function buildAutomationSimulationContext(
  trigger: AutomationTrigger,
  values: Record<string, unknown> | undefined,
): { context: AutomationContext; errors: string[] } {
  const context: AutomationContext = { event: {}, resource: {} };
  const errors: string[] = [];
  for (const [name, value] of Object.entries(values ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    const field = trigger.fields.find((candidate) => candidate.name === name);
    if (!field) {
      errors.push(
        `Test value "${name}" is not a field of "${trigger.eventType}". ` +
          `Known fields: ${trigger.fields.map((candidate) => candidate.name).join(', ')}.`,
      );
      continue;
    }
    if (typeof value !== field.type || (field.type === 'number' && !Number.isFinite(value))) {
      errors.push(`Test value "${name}" (${field.label}) must be a ${field.type}.`);
      continue;
    }
    if (field.values && typeof value === 'string' && !field.values.includes(value)) {
      errors.push(
        `Test value "${name}" must be one of: ${field.values.join(', ')} (got "${value}").`,
      );
      continue;
    }
    const [scope, ...rest] = name.split('.');
    const key = rest.join('.');
    if (scope === 'event') context.event[key] = value;
    else if (scope === 'resource') context.resource[key] = value;
  }
  return { context, errors };
}

/**
 * Mirrors the canonical command input checks the worker applies (catalog
 * type/required/enum/bounds, plus uuid shape for *Id inputs, which every
 * mapped command schema requires) so a test-run fails at the same step the
 * runtime would instead of promising an execution that cannot happen.
 */
function simulatedInputError(
  action: AutomationAction,
  inputs: Record<string, unknown>,
): string | null {
  for (const input of action.inputs) {
    const value = inputs[input.name];
    if (value === undefined || value === null || value === '') {
      if (input.required) {
        return `Action "${action.key}" needs input "${input.name}", but the test event gives it no value. Nothing was executed.`;
      }
      continue;
    }
    if (typeof value !== input.type || (input.type === 'number' && !Number.isFinite(value))) {
      return `Action "${action.key}" input "${input.name}" must be a ${input.type}, but the test value is a ${typeof value}. Nothing was executed.`;
    }
    if (input.values && typeof value === 'string' && !input.values.includes(value)) {
      return `Action "${action.key}" input "${input.name}" must be one of: ${input.values.join(', ')} (got "${value}"). Nothing was executed.`;
    }
    if (input.type === 'number' && typeof value === 'number') {
      if (input.min !== undefined && value < input.min) {
        return `Action "${action.key}" input "${input.name}" must be at least ${String(input.min)}. Nothing was executed.`;
      }
      if (input.max !== undefined && value > input.max) {
        return `Action "${action.key}" input "${input.name}" must be at most ${String(input.max)}. Nothing was executed.`;
      }
    }
    if (input.name.endsWith('Id') && typeof value === 'string' && !UUID_PATTERN.test(value)) {
      return `Action "${action.key}" input "${input.name}" must be a record id, but the test value "${value}" is not one. Nothing was executed.`;
    }
  }
  return null;
}

export async function simulateAutomationRun(input: {
  definition: unknown;
  /** Synthetic trigger values keyed by catalog field name, e.g. `resource.priority`. */
  values?: Record<string, unknown>;
  /** Virtual start time (ISO). Fixed default keeps traces deterministic. */
  now?: string;
}): Promise<AutomationSimulationResult> {
  const assumptions = [
    'This is a test only: no message is sent, no record changes and no run is saved.',
    'Waits are skipped instantly in the test; the real run would pause for the full wait.',
    'Where approval is needed, the test shows the pause, then continues as if a second person approved.',
  ];
  const { definition, errors: definitionErrors } = validateAutomationDefinition(input.definition);
  const trigger = definition ? automationTrigger(definition.trigger.eventType) : undefined;
  const base: AutomationSimulationResult = {
    simulation: true,
    sideEffects: 'none',
    valid: false,
    errors: [...definitionErrors],
    warnings: [],
    trigger: trigger ? { eventType: trigger.eventType, label: trigger.label } : null,
    context: { event: {}, resource: {} },
    trace: [],
    wouldExecute: [],
    approvalParks: [],
    waits: [],
    outcome: 'invalid',
    failure: null,
    assumptions,
    summary: 'This automation cannot be tested yet. Fix the problems above first.',
  };
  if (!definition || definitionErrors.length > 0 || !trigger) return base;

  const start = new Date(input.now ?? AUTOMATION_SIMULATION_DEFAULT_NOW);
  if (Number.isNaN(start.getTime())) {
    return { ...base, errors: ['The test start time is not a valid date.'] };
  }
  const { context, errors: valueErrors } = buildAutomationSimulationContext(trigger, input.values);
  if (valueErrors.length > 0) return { ...base, context, errors: valueErrors };

  const warnings: string[] = [];
  const referenced = new Set<string>();
  referencedFields(definition.steps, referenced);
  for (const name of [...referenced].sort()) {
    if (automationFieldValue(context, name) === undefined) {
      const field = trigger.fields.find((candidate) => candidate.name === name);
      warnings.push(
        `No test value for "${field?.label ?? name}" (${name}) — the test treats it as empty.`,
      );
    }
  }

  const trace: AutomationSimulationTraceStep[] = [
    {
      sequence: 1,
      stepKey: 'trigger',
      kind: 'trigger',
      outcome: 'test_event',
      plain:
        `Test event: ${trigger.label} (${trigger.eventType}). ` +
        'The values below are the test values you gave, not a real record.',
      detail: { eventType: trigger.eventType, values: input.values ?? {} },
    },
  ];
  const wouldExecute: AutomationWouldExecute[] = [];
  const approvalParks: AutomationSimulationResult['approvalParks'] = [];
  const waits: AutomationSimulationResult['waits'] = [];
  // Step definitions by key, so evidence can be rendered in plain words with
  // the exact condition/action the engine just evaluated.
  const stepByKey = new Map<string, AutomationStep>();
  const indexSteps = (steps: readonly AutomationStep[], path: string): void => {
    steps.forEach((step, index) => {
      const key = `${path}.${String(index)}`;
      stepByKey.set(key, step);
      if (step.kind === 'condition') {
        indexSteps(step.then, `${key}.then`);
        indexSteps(step.else, `${key}.else`);
      }
    });
  };
  indexSteps(definition.steps, 'steps');

  let virtualNow = start;
  const state = initialAutomationRunState(definition);
  let failure: string | null = null;
  // Bounded: at most one park per wait/action step plus the final advance.
  for (let advance = 0; advance < 100; advance += 1) {
    const result = await advanceAutomationRun(state, context, {
      executeAction: (call) => {
        const inputError = simulatedInputError(call.action, call.inputs);
        if (inputError) return Promise.reject(new Error(inputError));
        const needsApproval = call.action.risk === 'HIGH' || call.action.risk === 'CRITICAL';
        if (needsApproval && !call.approvalId) {
          return Promise.resolve({
            kind: 'approval_required',
            approvalId: `simulation:${call.stepKey}`,
          });
        }
        const resourceValue = call.inputs[call.action.resourceInput];
        wouldExecute.push({
          stepKey: call.stepKey,
          action: call.action.key,
          label: call.action.label,
          permission: call.action.permission,
          risk: call.action.risk,
          resourceType: call.action.resourceType,
          resourceId: typeof resourceValue === 'string' ? resourceValue : null,
          inputs: call.inputs,
          approvalRequired: needsApproval,
        });
        return Promise.resolve({
          kind: 'completed',
          result: { simulated: true, action: call.action.key },
        });
      },
      recordStep: (evidence) => {
        const step = stepByKey.get(evidence.stepKey);
        let plain: string;
        if (evidence.kind === 'condition' && step?.kind === 'condition') {
          const matched = evidence.outcome === 'matched';
          plain =
            `Check: ${describeCondition(step.condition, trigger, context)} — ` +
            `${matched ? 'yes' : 'no'}, so the "${matched ? 'then' : 'else'}" steps run.`;
        } else if (evidence.kind === 'wait' && step?.kind === 'wait') {
          plain =
            `Would wait ${plainDuration(step.durationMinutes)}, then continue. ` +
            'In this test the wait is skipped instantly.';
          waits.push({ stepKey: evidence.stepKey, durationMinutes: step.durationMinutes, plain });
        } else if (evidence.kind === 'action' && step?.kind === 'action') {
          const action = automationAction(step.action);
          const label = action?.label ?? step.action;
          if (evidence.outcome === 'approval_required') {
            plain =
              `Would pause here for approval: ${label} (${step.action}) is ` +
              `${(action?.risk ?? 'HIGH').toLowerCase()} risk, so a second person must approve ` +
              'before it runs. The test continues as if they approved.';
            approvalParks.push({ stepKey: evidence.stepKey, action: step.action, label, plain });
          } else if (evidence.outcome === 'failed') {
            plain = `Would stop here: ${plainScalar(evidence.detail['error'])}`;
          } else {
            const executed = wouldExecute.find((entry) => entry.stepKey === evidence.stepKey);
            const inputs = executed
              ? Object.entries(executed.inputs)
                  .filter(([, value]) => value !== undefined)
                  .map(([name, value]) => `${name} = ${plainScalar(value)}`)
                  .join(', ')
              : '';
            plain =
              `Would run: ${label} (${step.action})${inputs ? ` with ${inputs}` : ''}. ` +
              `Needs permission ${action?.permission ?? 'unknown'}, ` +
              `${(action?.risk ?? 'LOW').toLowerCase()} risk. ` +
              'In this test nothing is sent or changed.';
          }
        } else {
          plain = `${evidence.kind}: ${evidence.outcome.replaceAll('_', ' ')}.`;
        }
        trace.push({
          sequence: trace.length + 1,
          stepKey: evidence.stepKey,
          kind: evidence.kind,
          outcome: evidence.outcome,
          plain,
          detail: evidence.detail,
        });
        return Promise.resolve();
      },
      now: () => virtualNow,
    });
    if (result.kind === 'completed') break;
    if (result.kind === 'failed') {
      failure = result.error;
      break;
    }
    if (result.kind === 'waiting') {
      virtualNow = result.resumeAt;
      continue;
    }
    // waiting_approval: continue under the stated approval assumption; the
    // mock port completes the same step on the next advance.
    if (advance === 99) failure = 'The test did not finish. Nothing was executed.';
  }

  const outcome = failure ? 'failed' : 'completed';
  const summary = failure
    ? `The real run would stop: ${failure}`
    : wouldExecute.length === 0
      ? 'The real run would finish without running any action for this test event.'
      : `The real run would finish and run ${String(wouldExecute.length)} action${wouldExecute.length === 1 ? '' : 's'}: ` +
        `${wouldExecute.map((entry) => entry.label).join('; ')}.` +
        (approvalParks.length > 0
          ? ` It would pause for approval ${String(approvalParks.length)} time${approvalParks.length === 1 ? '' : 's'} first.`
          : '');
  return {
    simulation: true,
    sideEffects: 'none',
    valid: true,
    errors: [],
    warnings,
    trigger: { eventType: trigger.eventType, label: trigger.label },
    context,
    trace,
    wouldExecute,
    approvalParks,
    waits,
    outcome,
    failure,
    assumptions,
    summary,
  };
}
