import { z } from 'zod';
import { AI_TOOLS, resolveAiTool, type AiToolDefinition } from './index.js';

/**
 * AI operator definitions (workstream 11, first increment).
 *
 * An operator is a named, versioned job (Support, Sales, …) with a controlled
 * mode, an allowed tool set that is a strict subset of the @platform/ai-tools
 * catalog plus knowledge search, a knowledge scope, budget/rate caps and hard
 * safety gates. Definitions are code, like the tool catalog; per-tenant
 * enable/mode/tool-grant/cap overrides are tenant data (migration 0056) and
 * can only narrow a definition, never widen it.
 *
 * Mode vocabulary here is the operator-facing one from the workstream spec.
 * The AI gateway speaks OFF/COPILOT/APPROVAL/AUTONOMOUS (workstream 9);
 * `gatewayModeFor` is the single translation point.
 *
 * Hard gates, enforced in `decideOperatorProposal` and again downstream:
 *  - OFF (or a kill switch) never runs and never spends;
 *  - HIGH/CRITICAL proposals always park for second-person approval — no mode
 *    executes them directly, AUTO_WITHIN_POLICY included;
 *  - execution happens only through AiToolsService/CommandExecutor (canonical
 *    command path); an operator never calls a provider directly;
 *  - tenant isolation: tenant/actor/permissions come from the authenticated
 *    context and tenant config, never from model output or tool input;
 *  - human handover triggers stop the run and hand over instead of guessing.
 */

export const operatorModeSchema = z.enum(['OFF', 'SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY']);
export type OperatorMode = z.infer<typeof operatorModeSchema>;

/** Gateway (workstream 9) mode names for each operator mode. */
export function gatewayModeFor(mode: OperatorMode): 'OFF' | 'COPILOT' | 'APPROVAL' | 'AUTONOMOUS' {
  switch (mode) {
    case 'OFF':
      return 'OFF';
    case 'SUGGEST':
      return 'COPILOT';
    case 'APPROVE_EACH':
      return 'APPROVAL';
    case 'AUTO_WITHIN_POLICY':
      return 'AUTONOMOUS';
  }
}

export type OperatorKnowledgeScope = 'none' | 'members' | 'managers' | 'admins';

export interface OperatorToolGrantRef {
  toolId: string;
  toolVersion: number;
}

export interface OperatorCaps {
  /** Max operator runs per tenant per UTC day. */
  dailyRunCap: number;
  /** Max operator runs per tenant per rolling hour. */
  hourlyRunCap: number;
  /** Max estimated model cost per tenant per UTC day, minor currency units. */
  dailyCostCapMinor: number;
  currency: string;
  /** Max tool proposals accepted from one completion. */
  maxProposalsPerRun: number;
  /** Max output tokens requested from the gateway for one run. */
  maxOutputTokens: number;
}

export const HANDOVER_TRIGGERS = [
  'customer_requests_human',
  'knowledge_refused',
  'injection_suspected',
  'high_risk_proposal',
  'budget_or_rate_cap',
  'tool_not_allowed',
  'provider_unavailable',
  'low_confidence',
] as const;
export type HandoverTrigger = (typeof HANDOVER_TRIGGERS)[number];

export interface OperatorDefinition {
  /** Stable operator id, e.g. `support`. */
  id: string;
  version: number;
  name: string;
  description: string;
  /** Plain-word job summary for the UI. */
  plainSummary: string;
  /** Modes a tenant may select; OFF is always available (kill switch). */
  allowedModes: readonly OperatorMode[];
  /** Mode for a tenant with no config row: must be OFF (registry-validated). */
  defaultMode: OperatorMode;
  /** Subset of the ai-tools catalog (exact versions) this operator may propose. */
  allowedTools: readonly OperatorToolGrantRef[];
  /** Whether knowledge search may ground this operator, and at what scope. */
  knowledgeScope: OperatorKnowledgeScope;
  caps: OperatorCaps;
  handoverTriggers: readonly HandoverTrigger[];
  /**
   * Whether an inbound conversation message may trigger this operator
   * (increment 2). Tenant config must also opt in; default is no trigger.
   */
  channelEligible: boolean;
  /**
   * Minimum gateway confidence (0..1) for autonomous execution. Tenant
   * config may only raise it. Missing confidence counts as below threshold.
   */
  minConfidence: number;
  /** Versioned instruction summary sent as the system prompt. */
  instructions: string;
}

const tool = (toolId: string): OperatorToolGrantRef => ({ toolId, toolVersion: 1 });

const baseCaps = (overrides: Partial<OperatorCaps> = {}): OperatorCaps => ({
  dailyRunCap: 200,
  hourlyRunCap: 60,
  dailyCostCapMinor: 500,
  currency: 'USD',
  maxProposalsPerRun: 3,
  maxOutputTokens: 1024,
  ...overrides,
});

const ALL_MODES: readonly OperatorMode[] = ['OFF', 'SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY'];
const STANDARD_HANDOVER: readonly HandoverTrigger[] = [
  'customer_requests_human',
  'knowledge_refused',
  'injection_suspected',
  'high_risk_proposal',
  'budget_or_rate_cap',
  'tool_not_allowed',
  'provider_unavailable',
  'low_confidence',
];

function operator(definition: OperatorDefinition): OperatorDefinition {
  return definition;
}

/**
 * The ten required operators. Tool sets are strict subsets of the catalog
 * (increment 2 added message.send, ticket.reply, order.confirm/cancel,
 * recovery.offer.create, shipping tracking/label, returns.create and
 * campaign.create_draft) plus knowledge search. HIGH tools in a set
 * (order.cancel, recovery.offer.create, shipping.label.create,
 * ticket.sla_policy.archive) always park for second-person approval.
 * Campaign launch, refunds and customer notes are not tools. Operators are
 * never given a direct provider action.
 */
export const AI_OPERATORS: readonly OperatorDefinition[] = [
  operator({
    id: 'support',
    version: 1,
    name: 'Customer Support',
    description: 'Answers support questions from tenant knowledge and works tickets.',
    plainSummary: 'Helps customers, assigns and resolves tickets.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('ticket.assign'),
      tool('ticket.reply'),
      tool('ticket.resolve'),
      tool('conversation.assign'),
      // HIGH: proves the approval park; never executes without a second person.
      tool('ticket.sla_policy.archive'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps({ dailyRunCap: 500, hourlyRunCap: 120 }),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You are the customer support operator. Answer only from the cited tenant knowledge; if it does not cover the question, hand over to a human instead of guessing. Propose ticket actions only when the request clearly requires them.',
  }),
  operator({
    id: 'sales',
    version: 1,
    name: 'Sales Assistant',
    description: 'Helps with product questions and records lead qualification.',
    plainSummary: 'Answers product questions and updates lead scores.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('lead.qualify'),
      tool('conversation.assign'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You are the sales assistant. Answer from cited tenant knowledge, never invent prices or availability, and record lead qualification only from facts the customer stated.',
  }),
  operator({
    id: 'lead-qualification',
    version: 1,
    name: 'Lead Qualification',
    description: 'Scores and grades new leads from stated facts.',
    plainSummary: 'Scores new leads so the team calls the right people first.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [tool('customer.lookup'), tool('lead.qualify')],
    knowledgeScope: 'members',
    caps: baseCaps({ dailyRunCap: 300 }),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You qualify leads. Score only from facts present in the conversation; a disqualified lead always needs a stated reason. When facts are missing, suggest questions instead of guessing a score.',
  }),
  operator({
    id: 'order',
    version: 1,
    name: 'Order',
    description:
      'Answers order questions, requests cancellations and tracks shipments; cancelling parks for approval.',
    plainSummary: 'Helps with orders and tracking. Cancelling needs a person to approve.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('conversation.assign'),
      tool('shipping.tracking.get'),
      tool('order.cancellation.request'),
      // HIGH: parks for second-person approval.
      tool('order.cancel'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You help with order questions using cited tenant knowledge and tracking. Request a cancellation only with the customer stated reason; approving a cancellation always needs a second person.',
  }),
  operator({
    id: 'confirmation',
    version: 1,
    name: 'Confirmation',
    description: 'Confirms order details with customers from knowledge and conversation context.',
    plainSummary: 'Checks order details with the customer and records their confirmation.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('conversation.assign'),
      tool('order.confirm'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You confirm order details with the customer. Record confirmation only after the customer clearly confirms; Never promise a delivery date or price that is not in the cited knowledge or the conversation; hand disagreements to a human.',
  }),
  operator({
    id: 'recovery',
    version: 1,
    name: 'Recovery',
    description: 'Helps recover abandoned carts and failed orders with grounded answers.',
    plainSummary: 'Follows up abandoned carts; offers need a person to approve.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('conversation.assign'),
      // HIGH: parks for second-person approval; policy caps enforced by domain.
      tool('recovery.offer.create'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You help customers finish an order they left. Never invent discounts or pressure the customer; any offer parks for a person to approve.',
  }),
  operator({
    id: 'shipping',
    version: 1,
    name: 'Shipping',
    description: 'Answers delivery questions, reads tracking and queues labels behind approval.',
    plainSummary: 'Answers delivery questions and checks tracking. Labels need approval.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('conversation.assign'),
      tool('shipping.tracking.get'),
      // HIGH: parks for second-person approval.
      tool('shipping.label.create'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You answer shipping questions from cited tenant knowledge and live tracking. Hand address changes and delivery problems to a human; label creation parks for approval.',
  }),
  operator({
    id: 'returns',
    version: 1,
    name: 'Returns',
    description: 'Explains returns policy and creates return/exchange requests.',
    plainSummary: 'Explains the returns policy and opens return requests.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [
      tool('customer.lookup'),
      tool('message.send'),
      tool('ticket.assign'),
      tool('conversation.assign'),
      tool('returns.create'),
    ],
    knowledgeScope: 'members',
    caps: baseCaps(),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.6,
    instructions:
      'You explain the returns policy from cited knowledge exactly as written and may open a return request. You cannot approve a return or refund; route those decisions to a human.',
  }),
  operator({
    id: 'campaign-assistant',
    version: 1,
    name: 'Campaign Assistant',
    description: 'Drafts campaign copy grounded in manager-scoped knowledge.',
    plainSummary: 'Drafts campaigns for a person to review and launch.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [tool('customer.lookup'), tool('campaign.create_draft')],
    knowledgeScope: 'managers',
    caps: baseCaps({ dailyRunCap: 100, maxOutputTokens: 2048 }),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: false,
    minConfidence: 0.6,
    instructions:
      'You draft campaign copy from cited manager-scoped knowledge and may save it as a draft. A human reviews, schedules and launches every campaign.',
  }),
  operator({
    id: 'moderator',
    version: 1,
    name: 'Moderator',
    description: 'Routes abusive or off-topic conversations to a human moderator.',
    plainSummary: 'Watches conversations and routes problems to a person.',
    allowedModes: ALL_MODES,
    defaultMode: 'OFF',
    allowedTools: [tool('conversation.assign'), tool('ticket.assign'), tool('ticket.reply')],
    knowledgeScope: 'managers',
    caps: baseCaps({ dailyRunCap: 300 }),
    handoverTriggers: STANDARD_HANDOVER,
    channelEligible: true,
    minConfidence: 0.7,
    instructions:
      'You moderate conversations. Route abuse, threats or policy problems to a human moderator; never argue with the customer and never delete anything.',
  }),
] as const;

export class AiOperatorError extends Error {
  public constructor(
    public readonly code:
      | 'unknown_operator'
      | 'operator_off'
      | 'kill_switch_on'
      | 'mode_not_allowed'
      | 'tool_not_allowed'
      | 'budget_or_rate_cap'
      | 'invalid_config'
      | 'provider_unavailable'
      | 'permission_denied',
    message: string,
  ) {
    super(message);
    this.name = 'AiOperatorError';
  }
}

/**
 * Registry contract validation, run at module load. Fails closed: an operator
 * naming a tool outside the catalog, a non-positive cap, or a default mode
 * other than OFF never registers.
 */
export function validateOperatorRegistry(
  operators: readonly OperatorDefinition[],
  catalog: readonly AiToolDefinition[] = AI_TOOLS,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of operators) {
    const key = `${entry.id}@${String(entry.version)}`;
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(entry.id)) errors.push(`${key}: invalid operator id`);
    if (seen.has(key)) errors.push(`${key}: duplicate operator id and version`);
    seen.add(key);
    if (entry.defaultMode !== 'OFF') errors.push(`${key}: default mode must be OFF`);
    if (!entry.allowedModes.includes('OFF')) errors.push(`${key}: OFF must always be allowed`);
    for (const grant of entry.allowedTools) {
      const known = catalog.some(
        (candidate) => candidate.id === grant.toolId && candidate.version === grant.toolVersion,
      );
      if (!known)
        errors.push(
          `${key}: tool ${grant.toolId}@${String(grant.toolVersion)} is not in the ai-tools catalog`,
        );
    }
    const toolKeys = entry.allowedTools.map(
      (grant) => `${grant.toolId}@${String(grant.toolVersion)}`,
    );
    if (new Set(toolKeys).size !== toolKeys.length) errors.push(`${key}: duplicate allowed tool`);
    if (
      entry.caps.dailyRunCap < 1 ||
      entry.caps.hourlyRunCap < 1 ||
      entry.caps.dailyCostCapMinor < 0 ||
      entry.caps.maxProposalsPerRun < 1 ||
      entry.caps.maxProposalsPerRun > 10 ||
      entry.caps.maxOutputTokens < 1 ||
      entry.caps.maxOutputTokens > 8192
    )
      errors.push(`${key}: caps out of bounds`);
    if (!/^[A-Z]{3}$/.test(entry.caps.currency)) errors.push(`${key}: invalid cap currency`);
    if (entry.handoverTriggers.length === 0) errors.push(`${key}: handover triggers are required`);
    if (!(entry.minConfidence >= 0 && entry.minConfidence <= 1))
      errors.push(`${key}: minConfidence must be between 0 and 1`);
    if (!entry.handoverTriggers.includes('low_confidence'))
      errors.push(`${key}: low_confidence handover trigger is required`);
    if (!entry.instructions.trim()) errors.push(`${key}: instructions are required`);
  }
  return errors;
}

const registryErrors = validateOperatorRegistry(AI_OPERATORS);
if (registryErrors.length > 0)
  throw new Error(`AI operator registry is invalid: ${registryErrors.join('; ')}`);

export function resolveOperator(id: string): OperatorDefinition {
  const match = AI_OPERATORS.find((entry) => entry.id === id);
  if (!match) throw new AiOperatorError('unknown_operator', `Operator "${id}" does not exist`);
  return match;
}

export function operatorAllowsTool(
  definition: OperatorDefinition,
  toolId: string,
  toolVersion: number,
): boolean {
  return definition.allowedTools.some(
    (grant) => grant.toolId === toolId && grant.toolVersion === toolVersion,
  );
}

/** Per-tenant operator configuration; can only narrow the definition. */
export interface TenantOperatorConfig {
  operatorId: string;
  mode: OperatorMode;
  killSwitch: boolean;
  /** Null = every definition tool is granted; otherwise the granted subset. */
  toolGrants: readonly OperatorToolGrantRef[] | null;
  /** Knowledge collections this operator may search; empty = all in scope. */
  knowledgeCollectionIds: readonly string[];
  caps: OperatorCaps;
  configured: boolean;
  /** Opt-in: inbound conversation messages trigger this operator. */
  channelTriggerEnabled: boolean;
  /** Effective confidence floor; tenant may only raise the definition's. */
  minConfidence: number;
}

export function defaultTenantOperatorConfig(definition: OperatorDefinition): TenantOperatorConfig {
  return {
    operatorId: definition.id,
    mode: definition.defaultMode,
    killSwitch: false,
    toolGrants: null,
    knowledgeCollectionIds: [],
    caps: definition.caps,
    configured: false,
    channelTriggerEnabled: false,
    minConfidence: definition.minConfidence,
  };
}

/**
 * Validates a tenant config against its definition. A tenant may lower caps
 * and drop tools; raising a cap above the definition, granting a tool the
 * definition does not allow, or selecting a disallowed mode is rejected.
 */
export function validateTenantOperatorConfig(
  definition: OperatorDefinition,
  config: TenantOperatorConfig,
): string[] {
  const errors: string[] = [];
  if (config.operatorId !== definition.id) errors.push('config operator does not match definition');
  if (!definition.allowedModes.includes(config.mode))
    errors.push(`mode ${config.mode} is not allowed for ${definition.id}`);
  for (const grant of config.toolGrants ?? []) {
    if (!operatorAllowsTool(definition, grant.toolId, grant.toolVersion))
      errors.push(
        `tool ${grant.toolId}@${String(grant.toolVersion)} is outside the ${definition.id} allowed set`,
      );
  }
  if (config.caps.dailyRunCap > definition.caps.dailyRunCap)
    errors.push('dailyRunCap exceeds the operator definition cap');
  if (config.caps.hourlyRunCap > definition.caps.hourlyRunCap)
    errors.push('hourlyRunCap exceeds the operator definition cap');
  if (config.caps.dailyCostCapMinor > definition.caps.dailyCostCapMinor)
    errors.push('dailyCostCapMinor exceeds the operator definition cap');
  if (config.caps.maxProposalsPerRun > definition.caps.maxProposalsPerRun)
    errors.push('maxProposalsPerRun exceeds the operator definition cap');
  if (config.caps.maxOutputTokens > definition.caps.maxOutputTokens)
    errors.push('maxOutputTokens exceeds the operator definition cap');
  if (config.caps.currency !== definition.caps.currency)
    errors.push('cap currency must match the operator definition');
  if (config.channelTriggerEnabled && !definition.channelEligible)
    errors.push(`${definition.id} cannot be triggered by inbound conversation messages`);
  if (!(config.minConfidence >= definition.minConfidence && config.minConfidence <= 1))
    errors.push('minConfidence may only raise the operator definition floor (max 1)');
  if (
    config.caps.dailyRunCap < 1 ||
    config.caps.hourlyRunCap < 1 ||
    config.caps.dailyCostCapMinor < 0 ||
    config.caps.maxProposalsPerRun < 1 ||
    config.caps.maxOutputTokens < 1
  )
    errors.push('caps must be positive');
  return errors;
}

/** Effective tool set: definition ∩ tenant grants (null grants = definition). */
export function effectiveOperatorTools(
  definition: OperatorDefinition,
  config: TenantOperatorConfig,
): AiToolDefinition[] {
  return definition.allowedTools
    .filter(
      (grant) =>
        config.toolGrants === null ||
        config.toolGrants.some(
          (granted) => granted.toolId === grant.toolId && granted.toolVersion === grant.toolVersion,
        ),
    )
    .map((grant) => resolveAiTool(grant.toolId, grant.toolVersion));
}

export type ProposalDecisionAction = 'execute' | 'suggest' | 'park_approval' | 'reject';

export interface ProposalDecision {
  action: ProposalDecisionAction;
  reason: string;
  /** True when a human must take over instead of the operator continuing. */
  handover: boolean;
}

/**
 * The mode gate for one validated tool proposal. This is the operator-layer
 * decision only; execution still passes AiToolsService grants/RBAC/OPA and
 * the CommandExecutor approval park for HIGH/CRITICAL.
 */
export function decideOperatorProposal(input: {
  mode: OperatorMode;
  killSwitch: boolean;
  tool: AiToolDefinition;
  toolAllowed: boolean;
}): ProposalDecision {
  if (input.killSwitch)
    return { action: 'reject', reason: 'Kill switch is on for this operator', handover: true };
  if (input.mode === 'OFF') return { action: 'reject', reason: 'Operator is OFF', handover: true };
  if (!input.toolAllowed)
    return {
      action: 'reject',
      reason: `Tool ${input.tool.id} is not in this operator's allowed set`,
      handover: true,
    };
  const highRisk = input.tool.risk === 'HIGH' || input.tool.risk === 'CRITICAL';
  if (input.mode === 'SUGGEST')
    return {
      action: 'suggest',
      reason: highRisk
        ? 'SUGGEST mode records the proposal; HIGH risk would also need approval to execute'
        : 'SUGGEST mode records the proposal without executing',
      handover: false,
    };
  if (highRisk)
    return {
      action: 'park_approval',
      reason: `${input.tool.risk} risk always parks for second-person approval`,
      handover: false,
    };
  if (input.mode === 'APPROVE_EACH')
    return {
      action: 'park_approval',
      reason: 'APPROVE_EACH mode parks every proposal for a person to approve',
      handover: false,
    };
  // AUTO_WITHIN_POLICY: only LOW/MEDIUM allowlisted tools reach here.
  return {
    action: 'execute',
    reason: `AUTO_WITHIN_POLICY may execute ${input.tool.risk} allowlisted tools within caps`,
    handover: false,
  };
}

export interface OperatorUsageSnapshot {
  runsToday: number;
  runsThisHour: number;
  costTodayMinor: number;
}

/** Budget/rate cap check before any provider spend. Fail closed. */
export function checkOperatorCaps(
  caps: OperatorCaps,
  usage: OperatorUsageSnapshot,
): { allowed: boolean; reason: string | null } {
  if (usage.runsToday >= caps.dailyRunCap)
    return { allowed: false, reason: `Daily run cap reached (${String(caps.dailyRunCap)})` };
  if (usage.runsThisHour >= caps.hourlyRunCap)
    return { allowed: false, reason: `Hourly run cap reached (${String(caps.hourlyRunCap)})` };
  if (usage.costTodayMinor >= caps.dailyCostCapMinor)
    return {
      allowed: false,
      reason: `Daily cost cap reached (${String(caps.dailyCostCapMinor)} ${caps.currency} minor units)`,
    };
  return { allowed: true, reason: null };
}

const HUMAN_REQUEST_PATTERNS: readonly RegExp[] = [
  /\b(human|real person|agent|supervisor|manager|representative)\b/i,
  /(موظف|إنسان|انسان|مدير|مشرف|خدمة العملاء|شخص حقيقي|كلمني حد)/,
];

/** Deterministic handover signals from the customer text (EN + AR). */
export function detectHandoverTrigger(input: {
  text: string;
  knowledgeRefused?: boolean;
  injectionSuspected?: boolean;
}): HandoverTrigger | null {
  if (input.injectionSuspected) return 'injection_suspected';
  if (HUMAN_REQUEST_PATTERNS.some((pattern) => pattern.test(input.text)))
    return 'customer_requests_human';
  if (input.knowledgeRefused) return 'knowledge_refused';
  return null;
}

export type ConfidenceAssessment = 'ok' | 'low' | 'missing';

/**
 * Low-confidence signal (increment 2). The gateway reports `confidence`
 * (0..1) or null when the provider gives none. Missing is NOT assumed
 * confident: it counts as below threshold, so AUTO never executes on an
 * unreported signal. Callers hand over / suggest-only below threshold.
 */
export function assessConfidence(
  confidence: number | null | undefined,
  minConfidence: number,
): ConfidenceAssessment {
  if (confidence === null || confidence === undefined || !Number.isFinite(confidence))
    return 'missing';
  return confidence >= minConfidence ? 'ok' : 'low';
}

export function describeOperator(
  definition: OperatorDefinition,
  config: TenantOperatorConfig,
  tenantKillSwitch: boolean,
) {
  return {
    id: definition.id,
    version: definition.version,
    name: definition.name,
    description: definition.description,
    plainSummary: definition.plainSummary,
    allowedModes: definition.allowedModes,
    mode: config.mode,
    configured: config.configured,
    killSwitch: config.killSwitch,
    tenantKillSwitch,
    effectiveMode: tenantKillSwitch || config.killSwitch ? 'OFF' : config.mode,
    knowledgeScope: definition.knowledgeScope,
    knowledgeCollectionIds: config.knowledgeCollectionIds,
    caps: config.caps,
    definitionCaps: definition.caps,
    handoverTriggers: definition.handoverTriggers,
    channelEligible: definition.channelEligible,
    channelTriggerEnabled: config.channelTriggerEnabled,
    minConfidence: config.minConfidence,
    tools: definition.allowedTools.map((grant) => {
      const toolDefinition = resolveAiTool(grant.toolId, grant.toolVersion);
      return {
        toolId: grant.toolId,
        toolVersion: grant.toolVersion,
        risk: toolDefinition.risk,
        permission: toolDefinition.permission,
        granted:
          config.toolGrants === null ||
          config.toolGrants.some(
            (granted) =>
              granted.toolId === grant.toolId && granted.toolVersion === grant.toolVersion,
          ),
      };
    }),
  };
}
