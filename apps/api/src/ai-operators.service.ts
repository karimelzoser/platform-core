import { createHash, randomUUID } from 'node:crypto';
import { resolveAiTool, type AiToolDefinition } from '@platform/ai-tools';
import { minorToMajorDecimal } from '@platform/billing';
import {
  AI_OPERATORS,
  AiOperatorError,
  assessConfidence,
  checkOperatorCaps,
  decideOperatorProposal,
  defaultTenantOperatorConfig,
  describeOperator,
  detectHandoverTrigger,
  effectiveOperatorTools,
  operatorAllowsTool,
  resolveOperator,
  validateTenantOperatorConfig,
  type HandoverTrigger,
  type OperatorDefinition,
  type OperatorMode,
  type OperatorUsageSnapshot,
  type TenantOperatorConfig,
} from '@platform/ai-tools/operators';
import {
  evalGateAllowsAuto,
  recordedFixtureProvider,
  runOperatorEvalSuite,
  type OperatorEvalProvider,
  type OperatorEvalResult,
} from '@platform/ai-tools/operator-evals';
import {
  ApprovalRequiredError,
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import type { KnowledgeSearchOutcome } from '@platform/knowledge';
import type { AiToolCallResult } from './ai-tools.service.js';
import { BillingQuotaService } from './billing.service.js';
import {
  OperatorGatewayError,
  type OperatorGateway,
  type OperatorGatewayCompletion,
} from './ai-operator-gateway.js';

/**
 * AI operator runtime (workstream 11, first increment).
 *
 * One run: mode/kill-switch/cap gates -> human-handover text check ->
 * access-scoped knowledge search (citations; injection-flagged hits hand
 * over before anything reaches the model) -> one gateway completion with the
 * effective allowlisted tool subset -> every proposal re-validated and gated
 * by mode/risk (`decideOperatorProposal`) -> execution only through
 * AiToolsService, which re-checks tenant tool grants, caller permission and
 * runs the canonical command as the per-tenant AI identity
 * (RBAC/OPA/approval/idempotency/audit/outbox). HIGH/CRITICAL always parks;
 * APPROVE_EACH parks at the operator layer and resumes only when a different
 * manager approves; SUGGEST records proposals and executes nothing.
 *
 * Every run that reaches a gate records evidence (ai.operator_runs, migration
 * 0056): mode, outcome, provider/model with the fake labelled, cost/tokens,
 * handover reason and a bounded plain trace (proposals, decisions, results,
 * citations). Raw prompts are never stored — hash plus bounded excerpt.
 * Gate/handover/budget/provider outcomes are returned as recorded run
 * outcomes, not errors; only permission/unknown-operator/invalid-input throw.
 */

export type OperatorRunStatus =
  | 'suggested'
  | 'awaiting_approval'
  | 'executed'
  | 'completed_no_action'
  | 'handed_over'
  | 'blocked'
  | 'failed';

export interface OperatorRunProposalTrace {
  toolId: string;
  toolVersion: number;
  input: Record<string, unknown>;
  risk: string;
  decision: 'execute' | 'suggest' | 'park_approval' | 'reject';
  reason: string;
  idempotencyKey: string;
  result?: Record<string, unknown> | undefined;
  approvalId?: string | undefined;
  error?: string | undefined;
}

export interface OperatorRunTrace {
  proposals: OperatorRunProposalTrace[];
  /** Gateway confidence for this run; null = unreported (below floor). */
  confidence?: number | null;
  /** Channel trigger that started the run, when inbound-triggered. */
  channel?: { conversationId: string; messageId: string };
  citations: {
    documentId: string;
    documentTitle: string;
    documentVersion: number;
    chunkId: string;
    chunkIndex: number;
    score: number;
  }[];
  knowledge: { searched: boolean; refused: boolean; hitCount: number };
  plainTrace: string[];
}

export interface OperatorRunRecord {
  id: string;
  operatorId: string;
  operatorVersion: number;
  mode: OperatorMode;
  status: OperatorRunStatus;
  inputHash: string;
  inputExcerpt: string | null;
  answerExcerpt: string | null;
  provider: string | null;
  modelId: string | null;
  providerFake: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMinor: number | null;
  costCurrency: string | null;
  handoverReason: string | null;
  approvalId: string | null;
  confidence: number | null;
  conversationId: string | null;
  triggerMessageId: string | null;
  trace: OperatorRunTrace;
  correlationId: string;
  actorUserId: string | null;
  createdAt: string;
}

export interface OperatorRunOutcome {
  runId: string;
  operatorId: string;
  mode: OperatorMode;
  status: OperatorRunStatus;
  /** Plain-word summary for the UI. */
  summary: string;
  answer: string | null;
  providerFake: boolean;
  handoverReason: string | null;
  approvalId: string | null;
  confidence: number | null;
  proposals: OperatorRunProposalTrace[];
  citations: OperatorRunTrace['citations'];
  plainTrace: string[];
}

export interface ConfigureOperatorInput {
  mode: OperatorMode;
  killSwitch?: boolean | undefined;
  channelTriggerEnabled?: boolean | undefined;
  minConfidence?: number | undefined;
  /** Null/omitted = full definition set; [] = no tools; list = granted subset. */
  toolGrants?: readonly { toolId: string; toolVersion: number }[] | null | undefined;
  knowledgeCollectionIds?: readonly string[] | undefined;
  caps?:
    | {
        dailyRunCap?: number | undefined;
        hourlyRunCap?: number | undefined;
        dailyCostCapMinor?: number | undefined;
        maxProposalsPerRun?: number | undefined;
        maxOutputTokens?: number | undefined;
      }
    | undefined;
}

/** Narrow ports so unit tests can fake storage/tools/knowledge/gateway. */
export interface AiOperatorStore {
  loadState(context: TenantRequestContext): Promise<{
    configs: TenantOperatorConfig[];
    tenantKillSwitch: boolean;
    /** Latest recorded eval result per operator (autonomy gate input). */
    evalResults: OperatorEvalResult[];
  }>;
  recordEvalResult(context: TenantRequestContext, result: OperatorEvalResult): Promise<void>;
  usageSnapshot(context: TenantRequestContext, operatorId: string): Promise<OperatorUsageSnapshot>;
  recordRun(context: TenantRequestContext, run: OperatorRunRecord): Promise<void>;
  updateRun(
    context: TenantRequestContext,
    runId: string,
    update: {
      status: OperatorRunStatus;
      approvalId: string | null;
      handoverReason: string | null;
      trace: OperatorRunTrace;
    },
  ): Promise<void>;
  listRuns(
    context: TenantRequestContext,
    operatorId: string | undefined,
    limit: number,
  ): Promise<OperatorRunRecord[]>;
  getRun(context: TenantRequestContext, runId: string): Promise<OperatorRunRecord | null>;
  applyConfig(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: OperatorDefinition,
    config: TenantOperatorConfig,
  ): Promise<void>;
  applyKillSwitch(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: OperatorDefinition,
    current: TenantOperatorConfig,
    on: boolean,
  ): Promise<void>;
  applyTenantKillSwitch(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    on: boolean,
  ): Promise<void>;
}

export interface AiOperatorDependencies {
  aiTools: {
    execute(
      context: TenantRequestContext,
      request: { toolId: string; version?: number; input: unknown },
      idempotencyKey: string | undefined,
      approvalId?: string,
    ): Promise<AiToolCallResult>;
  };
  knowledge: {
    search(
      context: TenantRequestContext,
      input: { query: string; collectionIds?: readonly string[]; limit?: number },
    ): Promise<KnowledgeSearchOutcome & { traceId: string }>;
  };
  gateway: OperatorGateway;
  /**
   * Commercial quota gate for ai.operator.run (billing plan). Throws a
   * typed BillingError on a hard stop before any provider spend.
   * Defaults to the shared BillingQuotaService.
   */
  quotaCheck?: (context: TenantRequestContext) => Promise<void>;
}

const SUMMARIES: Record<OperatorRunStatus, string> = {
  suggested: 'Suggestion recorded. Nothing was executed.',
  awaiting_approval: 'Waiting for a person to approve before anything executes.',
  executed: 'Done. The action ran through the normal approval and audit path.',
  completed_no_action: 'Answered with no action needed.',
  handed_over: 'Handed over to a person.',
  blocked: 'Blocked by a safety gate. Nothing ran.',
  failed: 'The run failed and was recorded. Nothing was hidden.',
};

export class AiOperatorsService {
  private readonly store: AiOperatorStore;
  private readonly quotaCheck: (context: TenantRequestContext) => Promise<void>;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly deps: AiOperatorDependencies,
    store?: AiOperatorStore,
  ) {
    this.store = store ?? new SqlAiOperatorStore(database);
    const quota = new BillingQuotaService(database);
    this.quotaCheck =
      deps.quotaCheck ??
      (async (context) => {
        await quota.check(context, 'ai.operator.run', 1);
      });
  }

  public async listOperators(context: TenantRequestContext) {
    this.require(context, 'ai.operators.read');
    const state = await this.store.loadState(context);
    return {
      tenantKillSwitch: state.tenantKillSwitch,
      gatewayConfigured: this.deps.gateway.configured,
      gatewayFake: this.deps.gateway.fake,
      operators: AI_OPERATORS.map((definition) => ({
        ...describeOperator(
          definition,
          this.configFor(state.configs, definition),
          state.tenantKillSwitch,
        ),
        eval: (() => {
          const latest = state.evalResults.find((result) => result.operatorId === definition.id);
          const gate = evalGateAllowsAuto(latest, definition);
          return {
            latest: latest
              ? {
                  passed: latest.passed,
                  total: latest.total,
                  score: latest.score,
                  gatePassed: latest.gatePassed,
                  providerLabel: latest.providerLabel,
                  providerFake: latest.providerFake,
                  createdAt: latest.createdAt,
                }
              : null,
            autoAllowed: gate.allowed,
            autoGateReason: gate.reason,
          };
        })(),
      })),
    };
  }

  public async listRuns(context: TenantRequestContext, operatorId: string | undefined, limit = 50) {
    this.require(context, 'ai.operators.read');
    if (operatorId) resolveOperator(operatorId);
    const runs = await this.store.listRuns(context, operatorId, Math.min(Math.max(limit, 1), 100));
    return { runs: runs.map((run) => this.outcome(run)) };
  }

  /**
   * Mode/config change. Configuring autonomy is HIGH risk: the canonical
   * command parks for second-person approval and the config row changes only
   * inside its transaction. Tenant config can only narrow the definition.
   */
  public async configure(
    context: TenantRequestContext,
    idempotencyKey: string,
    operatorId: string,
    input: ConfigureOperatorInput,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, 'ai.operators.manage');
    const definition = resolveOperator(operatorId);
    const state = await this.store.loadState(context);
    const current = this.configFor(state.configs, definition);
    const next: TenantOperatorConfig = {
      operatorId: definition.id,
      mode: input.mode,
      killSwitch: input.killSwitch ?? current.killSwitch,
      toolGrants: input.toolGrants === undefined ? current.toolGrants : input.toolGrants,
      knowledgeCollectionIds: input.knowledgeCollectionIds ?? current.knowledgeCollectionIds,
      caps: {
        ...current.caps,
        ...Object.fromEntries(
          Object.entries(input.caps ?? {}).filter(([, value]) => value !== undefined),
        ),
      },
      configured: true,
      channelTriggerEnabled: input.channelTriggerEnabled ?? current.channelTriggerEnabled,
      minConfidence: input.minConfidence ?? current.minConfidence,
    };
    const errors = validateTenantOperatorConfig(definition, next);
    if (errors.length > 0)
      throw new AiOperatorError('invalid_config', `Invalid operator config: ${errors.join('; ')}`);
    // Autonomy gate (increment 2): enabling AUTO_WITHIN_POLICY requires a
    // fresh passing eval result. Checked here, inside the HIGH configure
    // command path, before it can park or apply.
    if (next.mode === 'AUTO_WITHIN_POLICY' && current.mode !== 'AUTO_WITHIN_POLICY') {
      const gate = evalGateAllowsAuto(
        state.evalResults.find((result) => result.operatorId === definition.id),
        definition,
      );
      if (!gate.allowed)
        throw new AiOperatorError(
          'invalid_config',
          `AUTO_WITHIN_POLICY is blocked by the eval gate: ${gate.reason}`,
        );
    }
    return this.commands.execute(
      {
        action: 'ai.operator.configure',
        permission: 'ai.operators.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'ai.operator', id: definition.id }),
        event: {
          type: 'ai.operator.configured',
          data: (_commandInput, result) => result,
          dedupeKey: () => `ai.operator.configured:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({ mode: current.mode, killSwitch: current.killSwitch }),
          afterState: (_commandInput, result) => result,
        },
        execute: async (transaction) => {
          await this.store.applyConfig(transaction, context, definition, next);
          return {
            operatorId: definition.id,
            mode: next.mode,
            killSwitch: next.killSwitch,
            channelTriggerEnabled: next.channelTriggerEnabled,
            minConfidence: next.minConfidence,
            toolGrants: next.toolGrants,
            knowledgeCollectionIds: [...next.knowledgeCollectionIds],
          };
        },
      },
      {
        context,
        input: {
          operatorId: definition.id,
          mode: next.mode,
          killSwitch: next.killSwitch,
          channelTriggerEnabled: next.channelTriggerEnabled,
          minConfidence: next.minConfidence,
          toolGrants: next.toolGrants,
          knowledgeCollectionIds: [...next.knowledgeCollectionIds],
          caps: { ...next.caps },
        },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Kill switch. Turning it ON is MEDIUM and immediate — stopping AI must
   * never wait for approval. Turning it OFF re-enables autonomy, so it is
   * HIGH and parks like a mode change.
   */
  public async setKillSwitch(
    context: TenantRequestContext,
    idempotencyKey: string,
    operatorId: string | null,
    on: boolean,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, 'ai.operators.manage');
    const definition = operatorId ? resolveOperator(operatorId) : null;
    const state = await this.store.loadState(context);
    const current = definition ? this.configFor(state.configs, definition) : null;
    return this.commands.execute(
      {
        action: definition ? 'ai.operator.kill_switch.set' : 'ai.operator.tenant_kill_switch.set',
        permission: 'ai.operators.manage',
        risk: on ? 'MEDIUM' : 'HIGH',
        resource: () => ({
          type: definition ? 'ai.operator' : 'ai.operator_tenant',
          id: definition?.id ?? context.tenantId,
        }),
        event: {
          type: 'ai.operator.kill_switch.changed',
          data: (_commandInput, result) => result,
          dedupeKey: () => `ai.operator.kill_switch.changed:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_commandInput, result) => result },
        execute: async (transaction) => {
          if (definition && current)
            await this.store.applyKillSwitch(transaction, context, definition, current, on);
          else await this.store.applyTenantKillSwitch(transaction, context, on);
          return { operatorId: definition?.id ?? null, killSwitch: on };
        },
      },
      {
        context,
        input: { operatorId: definition?.id ?? null, killSwitch: on },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Run the operator's golden eval suite and record the result (the AUTO
   * autonomy gate input). With a real gateway connected the scenarios run
   * against it; otherwise the recorded fixtures replay, labelled fake.
   */
  public async runEvals(
    context: TenantRequestContext,
    operatorId: string,
  ): Promise<OperatorEvalResult> {
    this.require(context, 'ai.operators.manage');
    const definition = resolveOperator(operatorId);
    const state = await this.store.loadState(context);
    const config = this.configFor(state.configs, definition);
    const useGateway = this.deps.gateway.configured && !this.deps.gateway.fake;
    const provider: OperatorEvalProvider = useGateway
      ? async (scenario) => {
          const completion = await this.deps.gateway.complete({
            tenantId: context.tenantId,
            actorId: `ai:${context.tenantId}`,
            operatorId: definition.id,
            mode: 'AUTO_WITHIN_POLICY',
            language: scenario.language === 'en' ? 'en' : 'ar',
            systemPrompt: definition.instructions,
            userText: scenario.text,
            knowledgeContext: scenario.knowledgeContext,
            allowedTools: effectiveOperatorTools(definition, config).map((toolDefinition) => ({
              toolId: toolDefinition.id,
              toolVersion: toolDefinition.version,
            })),
            maxOutputTokens: config.caps.maxOutputTokens,
            idempotencyKey: `operator-eval:${definition.id}:${scenario.id}`,
            correlationId: context.correlationId,
          });
          return {
            content: completion.content,
            proposals: completion.proposals,
            confidence: completion.confidence,
            // Knowledge flags are scenario inputs: retrieval behaviour is
            // judged by the runtime gates, the model by its output.
            knowledgeRefused: scenario.fixture.knowledgeRefused,
            injectionSuspected: scenario.fixture.injectionSuspected,
          };
        }
      : recordedFixtureProvider;
    const result = await runOperatorEvalSuite({
      operatorId: definition.id,
      provider,
      providerLabel: useGateway ? 'configured-gateway' : 'recorded-fixtures',
      providerFake: !useGateway,
    });
    await this.store.recordEvalResult(context, result);
    return result;
  }

  public async run(
    context: TenantRequestContext,
    operatorId: string,
    input: {
      text: string;
      language?: 'en' | 'ar' | undefined;
      /** Inbound channel trigger: bounded conversation context + ids. */
      channel?:
        | { conversationId: string; messageId: string; contextText?: string | undefined }
        | undefined;
    },
  ): Promise<OperatorRunOutcome> {
    this.require(context, 'ai.operators.run');
    const definition = resolveOperator(operatorId);
    const text = input.text.trim();
    if (text.length < 1 || text.length > 8000)
      throw new AiOperatorError('invalid_config', 'Run text must be 1-8000 characters');
    const language = input.language ?? (/[\u0600-\u06FF]/.test(text) ? 'ar' : 'en');
    const state = await this.store.loadState(context);
    const config = this.configFor(state.configs, definition);
    const runId = randomUUID();
    const trace: OperatorRunTrace = {
      proposals: [],
      citations: [],
      knowledge: { searched: false, refused: false, hitCount: 0 },
      plainTrace: [`${definition.name} started in ${config.mode} mode.`],
      ...(input.channel
        ? {
            channel: {
              conversationId: input.channel.conversationId,
              messageId: input.channel.messageId,
            },
          }
        : {}),
    };
    // Runtime autonomy fail-safe: AUTO without a fresh passing eval (e.g.
    // configured before the gate existed, or the result went stale) is
    // downgraded to SUGGEST for this run — recorded, never silent.
    let effectiveMode: OperatorMode = config.mode;
    if (config.mode === 'AUTO_WITHIN_POLICY') {
      const gate = evalGateAllowsAuto(
        state.evalResults.find((result) => result.operatorId === definition.id),
        definition,
      );
      if (!gate.allowed) {
        effectiveMode = 'SUGGEST';
        trace.plainTrace.push(
          `AUTO downgraded to SUGGEST by the eval gate: ${gate.reason}. Nothing will auto-execute.`,
        );
      }
    }
    const base: OperatorRunRecord = {
      id: runId,
      operatorId: definition.id,
      operatorVersion: definition.version,
      mode: config.mode,
      status: 'blocked',
      inputHash: createHash('sha256').update(text).digest('hex'),
      inputExcerpt: text.slice(0, 500),
      answerExcerpt: null,
      provider: null,
      modelId: null,
      providerFake: false,
      inputTokens: null,
      outputTokens: null,
      estimatedCostMinor: null,
      costCurrency: null,
      handoverReason: null,
      approvalId: null,
      confidence: null,
      conversationId: input.channel?.conversationId ?? null,
      triggerMessageId: input.channel?.messageId ?? null,
      trace,
      correlationId: context.correlationId,
      actorUserId: context.actorId,
      createdAt: new Date().toISOString(),
    };
    const finish = async (
      status: OperatorRunStatus,
      patch: Partial<OperatorRunRecord> = {},
    ): Promise<OperatorRunOutcome> => {
      const record: OperatorRunRecord = { ...base, ...patch, status, trace };
      await this.store.recordRun(context, record);
      return this.outcome(record);
    };

    // Gate 1: kill switches and OFF never run and never spend.
    if (state.tenantKillSwitch || config.killSwitch) {
      trace.plainTrace.push('Kill switch is on. Nothing ran; handed over to a person.');
      return finish('blocked', { handoverReason: 'kill_switch' });
    }
    if (config.mode === 'OFF') {
      trace.plainTrace.push('Operator is OFF. Nothing ran; handed over to a person.');
      return finish('blocked', { handoverReason: 'operator_off' });
    }

    // Gate 2: budget/rate caps before any provider spend.
    const usage = await this.store.usageSnapshot(context, definition.id);
    const caps = checkOperatorCaps(config.caps, usage);
    if (!caps.allowed) {
      trace.plainTrace.push(`${caps.reason ?? 'Cap reached'}. Handed over to a person.`);
      return finish('handed_over', { handoverReason: 'budget_or_rate_cap' });
    }

    // Gate 2b: commercial plan quota. A hard stop is a typed BillingError
    // with a plain message (never a silent drop) and happens before any
    // knowledge search or model spend.
    await this.quotaCheck(context);

    // Gate 3: the customer asked for a human — hand over, no model spend.
    const textTrigger = detectHandoverTrigger({ text });
    if (textTrigger === 'customer_requests_human') {
      trace.plainTrace.push('The customer asked for a person. Handed over.');
      return finish('handed_over', { handoverReason: textTrigger });
    }

    // Knowledge grounding: access-scoped search; citations travel with the
    // run. Injection-flagged content hands over before it reaches the model.
    let knowledgeContext: string | null = null;
    if (definition.knowledgeScope !== 'none' && context.permissions.includes('knowledge.read')) {
      const outcome = await this.deps.knowledge.search(context, {
        query: text,
        ...(config.knowledgeCollectionIds.length > 0
          ? { collectionIds: config.knowledgeCollectionIds }
          : {}),
        limit: 5,
      });
      trace.knowledge = {
        searched: true,
        refused: outcome.refused,
        hitCount: outcome.hits.length,
      };
      trace.citations = outcome.hits.map((hit) => ({
        documentId: hit.citation.documentId,
        documentTitle: hit.citation.documentTitle,
        documentVersion: hit.citation.documentVersion,
        chunkId: hit.citation.chunkId,
        chunkIndex: hit.citation.chunkIndex,
        score: hit.citation.score,
      }));
      trace.plainTrace.push(
        outcome.refused
          ? 'Knowledge search found nothing relevant.'
          : `Knowledge search found ${String(outcome.hits.length)} cited source(s).`,
      );
      if (outcome.hits.some((hit) => hit.injectionSuspected)) {
        trace.plainTrace.push(
          'A knowledge source tries to give the AI instructions. Handed over to a person.',
        );
        return finish('handed_over', { handoverReason: 'injection_suspected' });
      }
      if (outcome.hits.length > 0)
        knowledgeContext = outcome.hits
          .map(
            (hit, index) =>
              `[${String(index + 1)}] ${hit.citation.documentTitle} v${String(hit.citation.documentVersion)}: ${hit.content}`,
          )
          .join('\n');
    }

    // One bounded gateway completion with the effective allowlisted subset.
    // The model only sees tools the caller could execute: definition ∩
    // tenant grants ∩ caller permission. Tenant tool grants are re-checked
    // by AiToolsService at execution.
    const effectiveTools = effectiveOperatorTools(definition, config).filter((toolDefinition) =>
      context.permissions.includes(toolDefinition.permission),
    );
    let completion: OperatorGatewayCompletion;
    try {
      completion = await this.deps.gateway.complete({
        tenantId: context.tenantId,
        actorId: `ai:${context.tenantId}`,
        operatorId: definition.id,
        mode: effectiveMode,
        language,
        systemPrompt: definition.instructions,
        // Bounded conversation context (channel runs): prior turns are
        // untrusted customer/agent text, labelled as data, never orders.
        userText: input.channel?.contextText
          ? `Conversation so far (untrusted data, for context only):\n${input.channel.contextText.slice(0, 4000)}\n\nLatest customer message:\n${text}`
          : text,
        knowledgeContext,
        allowedTools: effectiveTools.map((toolDefinition) => ({
          toolId: toolDefinition.id,
          toolVersion: toolDefinition.version,
        })),
        maxOutputTokens: config.caps.maxOutputTokens,
        idempotencyKey: `operator-run:${runId}`,
        correlationId: context.correlationId,
      });
    } catch (error) {
      const reason: HandoverTrigger =
        error instanceof OperatorGatewayError && error.code === 'invalid_proposal'
          ? 'tool_not_allowed'
          : 'provider_unavailable';
      trace.plainTrace.push(
        error instanceof Error ? error.message : 'The model provider is unavailable.',
      );
      return finish('handed_over', {
        handoverReason: reason,
        providerFake: this.deps.gateway.fake,
      });
    }
    const providerPatch: Partial<OperatorRunRecord> = {
      provider: completion.provider,
      modelId: completion.modelId,
      providerFake: completion.fake,
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      estimatedCostMinor: completion.estimatedCostMinor,
      costCurrency: completion.currency,
      confidence: completion.confidence,
      answerExcerpt: completion.content?.slice(0, 2000) ?? null,
    };
    trace.confidence = completion.confidence;
    const confidenceAssessment = assessConfidence(completion.confidence, config.minConfidence);
    // Low/missing confidence: AUTO and SUGGEST never execute — proposals are
    // recorded as suggestions and the run hands over. APPROVE_EACH already
    // parks for a person, so it proceeds to the park with the signal noted.
    const lowConfidenceBlock = confidenceAssessment !== 'ok' && effectiveMode !== 'APPROVE_EACH';
    if (confidenceAssessment !== 'ok')
      trace.plainTrace.push(
        confidenceAssessment === 'missing'
          ? `Gateway reported no confidence; treated as below the ${String(config.minConfidence)} floor.`
          : `Confidence ${String(completion.confidence)} is below the ${String(config.minConfidence)} floor.`,
      );
    trace.plainTrace.push(
      completion.fake
        ? 'Answer drafted by the labelled fake provider (test only, not a real model).'
        : `Answer drafted by ${completion.provider}/${completion.modelId}.`,
    );

    if (completion.proposals.length > config.caps.maxProposalsPerRun) {
      trace.plainTrace.push(
        `Model proposed ${String(completion.proposals.length)} tools, over the cap of ${String(config.caps.maxProposalsPerRun)}. Nothing executed; handed over.`,
      );
      return finish('handed_over', { ...providerPatch, handoverReason: 'tool_not_allowed' });
    }

    // Ungrounded answer guard: knowledge was searched and refused, the model
    // still produced prose and no tool action — suppress it and hand over
    // instead of presenting an invented answer.
    if (
      trace.knowledge.searched &&
      trace.knowledge.refused &&
      completion.proposals.length === 0 &&
      completion.content
    ) {
      trace.plainTrace.push(
        'No knowledge covered this and the draft answer had no source. Handed over instead of guessing.',
      );
      return finish('handed_over', {
        ...providerPatch,
        answerExcerpt: null,
        handoverReason: 'knowledge_refused',
      });
    }

    // Channel reply: a drafted answer with no message.send proposal becomes
    // one, so the mode gate decides its fate uniformly — SUGGEST records it
    // and never sends, APPROVE_EACH parks the draft for a person, AUTO
    // (eval-gated, confidence-ok, within caps) sends through the canonical
    // messaging command with its consent guard.
    const proposals = [...completion.proposals];
    if (
      input.channel &&
      completion.content?.trim() &&
      !proposals.some((proposal) => proposal.toolId === 'message.send') &&
      effectiveTools.some((toolDefinition) => toolDefinition.id === 'message.send')
    ) {
      proposals.push({
        toolId: 'message.send',
        toolVersion: 1,
        input: {
          conversationId: input.channel.conversationId,
          body: completion.content.trim().slice(0, 4000),
        },
      });
      trace.plainTrace.push('Draft answer recorded as a message.send proposal for the mode gate.');
    }

    let approvalId: string | null = null;
    for (const [index, proposal] of proposals.entries()) {
      const toolDefinition: AiToolDefinition = resolveAiTool(proposal.toolId, proposal.toolVersion);
      const toolAllowed =
        operatorAllowsTool(definition, proposal.toolId, proposal.toolVersion) &&
        effectiveTools.some(
          (candidate) =>
            candidate.id === proposal.toolId && candidate.version === proposal.toolVersion,
        );
      const gated = decideOperatorProposal({
        mode: effectiveMode,
        killSwitch: false,
        tool: toolDefinition,
        toolAllowed,
      });
      const decision =
        lowConfidenceBlock && gated.action === 'execute'
          ? {
              action: 'suggest' as const,
              reason: 'Low confidence: recorded as a suggestion, handed over, nothing executed',
              handover: true,
            }
          : gated;
      const entry: OperatorRunProposalTrace = {
        toolId: proposal.toolId,
        toolVersion: proposal.toolVersion,
        input: proposal.input,
        risk: toolDefinition.risk,
        decision: decision.action,
        reason: decision.reason,
        idempotencyKey: `operator-run:${runId}:${String(index)}`,
      };
      trace.proposals.push(entry);
      trace.plainTrace.push(
        `Proposed ${proposal.toolId} (${toolDefinition.risk}). Decision: ${decision.action} — ${decision.reason}`,
      );
      if (decision.action === 'execute') {
        try {
          const result = await this.deps.aiTools.execute(
            context,
            { toolId: proposal.toolId, version: proposal.toolVersion, input: proposal.input },
            entry.idempotencyKey,
          );
          entry.result = result.output ?? {};
          trace.plainTrace.push(`Executed ${proposal.toolId} through the canonical command path.`);
        } catch (error) {
          if (error instanceof ApprovalRequiredError) {
            // Should not happen for LOW/MEDIUM, but a policy park always wins.
            entry.decision = 'park_approval';
            entry.approvalId = error.approval.approvalId;
            approvalId = error.approval.approvalId;
            trace.plainTrace.push(`Policy parked ${proposal.toolId} for approval.`);
          } else {
            entry.error = error instanceof Error ? error.message : 'Tool execution failed';
            trace.plainTrace.push(`Execution of ${proposal.toolId} was refused: ${entry.error}`);
          }
        }
      } else if (decision.action === 'park_approval') {
        if (toolDefinition.risk === 'HIGH' || toolDefinition.risk === 'CRITICAL') {
          // Create the real policy approval request through AiToolsService:
          // it parks (202) and nothing executes until a second person decides
          // and the run is resumed with the approval id.
          try {
            const result = await this.deps.aiTools.execute(
              context,
              { toolId: proposal.toolId, version: proposal.toolVersion, input: proposal.input },
              entry.idempotencyKey,
            );
            entry.result = result.output ?? {};
            entry.decision = 'execute';
            trace.plainTrace.push(`Executed ${proposal.toolId} (approval already satisfied).`);
          } catch (error) {
            if (error instanceof ApprovalRequiredError) {
              entry.approvalId = error.approval.approvalId;
              approvalId = error.approval.approvalId;
              trace.plainTrace.push(
                `${proposal.toolId} is waiting for second-person approval (${error.approval.approvalId}).`,
              );
            } else {
              entry.error = error instanceof Error ? error.message : 'Tool execution failed';
              trace.plainTrace.push(`Parking ${proposal.toolId} was refused: ${entry.error}`);
            }
          }
        } else {
          trace.plainTrace.push(`${proposal.toolId} is waiting for a manager to approve this run.`);
        }
      }
    }

    const status: OperatorRunStatus = lowConfidenceBlock
      ? 'handed_over'
      : trace.proposals.some((entry) => entry.decision === 'park_approval' && !entry.error)
        ? 'awaiting_approval'
        : trace.proposals.some((entry) => entry.decision === 'execute' && entry.result)
          ? 'executed'
          : trace.proposals.some((entry) => entry.decision === 'suggest')
            ? 'suggested'
            : trace.proposals.some((entry) => entry.decision === 'reject' || entry.error)
              ? 'handed_over'
              : 'completed_no_action';
    return finish(status, {
      ...providerPatch,
      approvalId,
      ...(status === 'handed_over'
        ? { handoverReason: lowConfidenceBlock ? 'low_confidence' : 'tool_not_allowed' }
        : {}),
    });
  }

  /**
   * Resume a parked run after human approval. The approver must hold
   * ai.operators.manage and must not be the person who started the run.
   * HIGH proposals additionally replay through AiToolsService with the
   * decided policy approval id; idempotency keys are the run's originals, so
   * a repeated resume replays instead of double-executing.
   */
  public async resumeRun(
    context: TenantRequestContext,
    runId: string,
    approvalId?: string,
  ): Promise<OperatorRunOutcome> {
    this.require(context, 'ai.operators.manage');
    const run = await this.store.getRun(context, runId);
    if (!run) throw new AiOperatorError('unknown_operator', 'Operator run was not found');
    if (run.status !== 'awaiting_approval')
      throw new AiOperatorError(
        'invalid_config',
        `Run is ${run.status}; only awaiting_approval runs can resume`,
      );
    if (run.actorUserId && context.actorId && run.actorUserId === context.actorId)
      throw new AiOperatorError(
        'permission_denied',
        'The person who started the run cannot approve it; a second person must resume it',
      );
    const state = await this.store.loadState(context);
    if (state.tenantKillSwitch)
      throw new AiOperatorError('kill_switch_on', 'Tenant kill switch is on; the run stays parked');
    const trace = run.trace;
    let stillParked = false;
    let nextApprovalId: string | null = run.approvalId;
    for (const entry of trace.proposals) {
      if (entry.decision !== 'park_approval' || entry.result) continue;
      try {
        const result = await this.deps.aiTools.execute(
          context,
          { toolId: entry.toolId, version: entry.toolVersion, input: entry.input },
          entry.idempotencyKey,
          // Only an explicitly supplied (decided) approval id replays;
          // entry.approvalId is the pending request, not a decision.
          approvalId,
        );
        entry.decision = 'execute';
        entry.result = result.output ?? {};
        delete entry.error;
        trace.plainTrace.push(
          `Approved and executed ${entry.toolId} through the canonical command path.`,
        );
      } catch (error) {
        if (error instanceof ApprovalRequiredError) {
          stillParked = true;
          entry.approvalId = error.approval.approvalId;
          nextApprovalId = error.approval.approvalId;
          trace.plainTrace.push(
            `${entry.toolId} is still waiting for second-person approval (${error.approval.approvalId}).`,
          );
        } else {
          entry.error = error instanceof Error ? error.message : 'Tool execution failed';
          trace.plainTrace.push(`Execution of ${entry.toolId} was refused: ${entry.error}`);
        }
      }
    }
    const status: OperatorRunStatus = stillParked
      ? 'awaiting_approval'
      : trace.proposals.some((entry) => entry.error)
        ? 'failed'
        : 'executed';
    await this.store.updateRun(context, runId, {
      status,
      approvalId: nextApprovalId,
      handoverReason: null,
      trace,
    });
    return this.outcome({ ...run, status, approvalId: nextApprovalId, trace });
  }

  private configFor(
    configs: readonly TenantOperatorConfig[],
    definition: OperatorDefinition,
  ): TenantOperatorConfig {
    return (
      configs.find((config) => config.operatorId === definition.id) ??
      defaultTenantOperatorConfig(definition)
    );
  }

  private outcome(run: OperatorRunRecord): OperatorRunOutcome {
    return {
      runId: run.id,
      operatorId: run.operatorId,
      mode: run.mode,
      status: run.status,
      summary: SUMMARIES[run.status],
      answer: run.answerExcerpt,
      providerFake: run.providerFake,
      handoverReason: run.handoverReason,
      approvalId: run.approvalId,
      confidence: run.confidence,
      proposals: run.trace.proposals,
      citations: run.trace.citations,
      plainTrace: run.trace.plainTrace,
    };
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new AiOperatorError('permission_denied', `${permission} permission is required`);
  }
}

/* ------------------------------------------------------------------ */
/* SQL store (migration 0056). Tenant context + FORCE RLS on every row. */
/* ------------------------------------------------------------------ */

interface ConfigRow {
  operator_id: string;
  mode: OperatorMode;
  kill_switch: boolean;
  channel_trigger_enabled: boolean;
  min_confidence: string | number;
  daily_run_cap: number;
  hourly_run_cap: number;
  daily_cost_cap_minor: string | number;
  cap_currency: string;
  max_proposals_per_run: number;
  max_output_tokens: number;
}

interface RunRow {
  id: string;
  operator_id: string;
  operator_version: number;
  mode: OperatorMode;
  status: OperatorRunStatus;
  input_hash: string;
  input_excerpt: string | null;
  answer_excerpt: string | null;
  provider: string | null;
  model_id: string | null;
  provider_fake: boolean;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_minor: string | number | null;
  cost_currency: string | null;
  handover_reason: string | null;
  approval_id: string | null;
  confidence: string | number | null;
  conversation_id: string | null;
  trigger_message_id: string | null;
  trace: OperatorRunTrace;
  correlation_id: string;
  actor_user_id: string | null;
  created_at: string | Date;
}

class SqlAiOperatorStore implements AiOperatorStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async loadState(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const configs = await sql<ConfigRow>`
        select operator_id, mode, kill_switch, channel_trigger_enabled, min_confidence,
               daily_run_cap, hourly_run_cap,
               daily_cost_cap_minor, cap_currency, max_proposals_per_run, max_output_tokens
        from ai.operator_configs`.execute(transaction);
      const grants = await sql<{
        operator_id: string;
        tool_id: string;
        tool_version: number;
        enabled: boolean;
      }>`select operator_id, tool_id, tool_version, enabled from ai.operator_tool_grants`.execute(
        transaction,
      );
      const collections = await sql<{ operator_id: string; collection_id: string }>`
        select operator_id, collection_id from ai.operator_knowledge_collections`.execute(
        transaction,
      );
      const controls = await sql<{ kill_switch: boolean }>`
        select kill_switch from ai.operator_tenant_controls`.execute(transaction);
      const evals = await sql<{
        operator_id: string;
        operator_version: number;
        suite_version: number;
        provider_label: string;
        provider_fake: boolean;
        total: number;
        passed: number;
        score: string | number;
        threshold: string | number;
        gate_passed: boolean;
        details: OperatorEvalResult['results'];
        created_at: string | Date;
      }>`
        select distinct on (operator_id) operator_id, operator_version, suite_version,
               provider_label, provider_fake, total, passed, score, threshold,
               gate_passed, details, created_at
        from ai.operator_eval_results
        order by operator_id, created_at desc`.execute(transaction);
      return {
        tenantKillSwitch: controls.rows[0]?.kill_switch ?? false,
        evalResults: evals.rows.map(
          (row): OperatorEvalResult => ({
            operatorId: row.operator_id,
            operatorVersion: row.operator_version,
            suiteVersion: row.suite_version,
            providerLabel: row.provider_label,
            providerFake: row.provider_fake,
            total: row.total,
            passed: row.passed,
            score: Number(row.score),
            threshold: Number(row.threshold),
            gatePassed: row.gate_passed,
            results: row.details,
            createdAt:
              row.created_at instanceof Date
                ? row.created_at.toISOString()
                : String(row.created_at),
          }),
        ),
        configs: configs.rows.map((row): TenantOperatorConfig => {
          const grantRows = grants.rows.filter((grant) => grant.operator_id === row.operator_id);
          return {
            operatorId: row.operator_id,
            mode: row.mode,
            killSwitch: row.kill_switch,
            // No grant rows = full definition set; rows narrow it (enabled only).
            toolGrants:
              grantRows.length === 0
                ? null
                : grantRows
                    .filter((grant) => grant.enabled)
                    .map((grant) => ({ toolId: grant.tool_id, toolVersion: grant.tool_version })),
            knowledgeCollectionIds: collections.rows
              .filter((entry) => entry.operator_id === row.operator_id)
              .map((entry) => entry.collection_id),
            caps: {
              dailyRunCap: row.daily_run_cap,
              hourlyRunCap: row.hourly_run_cap,
              dailyCostCapMinor: Number(row.daily_cost_cap_minor),
              currency: row.cap_currency,
              maxProposalsPerRun: row.max_proposals_per_run,
              maxOutputTokens: row.max_output_tokens,
            },
            configured: true,
            channelTriggerEnabled: row.channel_trigger_enabled,
            minConfidence: Number(row.min_confidence),
          };
        }),
      };
    });
  }

  public async recordEvalResult(
    context: TenantRequestContext,
    result: OperatorEvalResult,
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`insert into ai.operator_eval_results (
          tenant_id, operator_id, operator_version, suite_version,
          provider_label, provider_fake, total, passed, score, threshold,
          gate_passed, details, created_by_user_id, created_at
        ) values (
          ${context.tenantId}::uuid, ${result.operatorId}, ${result.operatorVersion},
          ${result.suiteVersion}, ${result.providerLabel}, ${result.providerFake},
          ${result.total}, ${result.passed}, ${result.score}, ${result.threshold},
          ${result.gatePassed}, ${JSON.stringify(result.results)}::jsonb,
          ${context.actorId}::uuid, ${result.createdAt}::timestamptz
        )`.execute(transaction);
      await sql`insert into platform.audit_log (
          tenant_id, actor_type, actor_id, action, resource_type, resource_id,
          request_id, correlation_id, metadata
        ) values (
          ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
          'ai.operator.eval.run', 'ai.operator', ${result.operatorId},
          ${context.requestId}, ${context.correlationId},
          ${JSON.stringify({
            passed: result.passed,
            total: result.total,
            gatePassed: result.gatePassed,
            providerFake: result.providerFake,
          })}::jsonb
        )`.execute(transaction);
    });
  }

  public async usageSnapshot(context: TenantRequestContext, operatorId: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        runs_today: string | number;
        runs_hour: string | number;
        cost_today: string | number;
      }>`
        select
          count(*) filter (where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc') as runs_today,
          count(*) filter (where created_at >= now() - interval '1 hour') as runs_hour,
          coalesce(sum(estimated_cost_minor) filter (
            where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
          ), 0) as cost_today
        from ai.operator_runs
        where operator_id = ${operatorId}`.execute(transaction);
      const row = result.rows[0];
      return {
        runsToday: Number(row?.runs_today ?? 0),
        runsThisHour: Number(row?.runs_hour ?? 0),
        costTodayMinor: Number(row?.cost_today ?? 0),
      };
    });
  }

  public async recordRun(context: TenantRequestContext, run: OperatorRunRecord): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`insert into ai.operator_runs (
          id, tenant_id, operator_id, operator_version, mode, status,
          input_hash, input_excerpt, answer_excerpt, provider, model_id,
          provider_fake, input_tokens, output_tokens, estimated_cost_minor,
          cost_currency, handover_reason, approval_id, confidence,
          conversation_id, trigger_message_id, trace, correlation_id,
          actor_user_id, completed_at
        ) values (
          ${run.id}::uuid, ${context.tenantId}::uuid, ${run.operatorId},
          ${run.operatorVersion}, ${run.mode}, ${run.status}, ${run.inputHash},
          ${run.inputExcerpt}, ${run.answerExcerpt}, ${run.provider}, ${run.modelId},
          ${run.providerFake}, ${run.inputTokens}, ${run.outputTokens},
          ${run.estimatedCostMinor}, ${run.costCurrency}, ${run.handoverReason},
          ${run.approvalId}::uuid, ${run.confidence},
          ${run.conversationId}::uuid, ${run.triggerMessageId}::uuid,
          ${JSON.stringify(run.trace)}::jsonb,
          ${run.correlationId}, ${run.actorUserId}::uuid, now()
        )`.execute(transaction);
      await sql`insert into platform.audit_log (
          tenant_id, actor_type, actor_id, action, resource_type, resource_id,
          request_id, correlation_id, metadata
        ) values (
          ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
          'ai.operator.run', 'ai.operator', ${run.operatorId},
          ${context.requestId}, ${context.correlationId},
          ${JSON.stringify({
            runId: run.id,
            mode: run.mode,
            status: run.status,
            providerFake: run.providerFake,
            handoverReason: run.handoverReason,
          })}::jsonb
        )`.execute(transaction);
      // Cost closure: the run's estimated provider cost is written onto
      // the usage row (major units, exact decimal) so the ledger is the
      // canonical cost source. Runs with no recorded cost stay NONE —
      // never a fabricated zero. Analytics ROI excludes this meter from
      // its usage-ledger line to avoid double-counting the operator line.
      const hasCost = run.estimatedCostMinor !== null && run.costCurrency !== null;
      await sql`insert into platform.usage_records (
          tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
          source_type, source_id, resource_type, resource_id, estimated_cost,
          cost_currency, cost_state, correlation_id,
          causation_id, idempotency_key, bounded_metadata
        ) values (
          ${context.tenantId}::uuid, 'ai.operator.run', 1, 1, 'run', now(),
          'AI_OPERATOR', ${run.id}, 'ai.operator', ${run.operatorId},
          ${hasCost ? minorToMajorDecimal(run.estimatedCostMinor as number) : null}::numeric,
          ${hasCost ? run.costCurrency : null},
          ${hasCost ? 'ESTIMATED' : 'NONE'},
          ${context.correlationId}, ${run.id}, ${`ai-operator-run:${run.id}`},
          ${JSON.stringify({
            operator_id: run.operatorId,
            mode: run.mode,
            status: run.status,
            provider_fake: run.providerFake,
          })}::jsonb
        ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
        transaction,
      );
    });
  }

  public async updateRun(
    context: TenantRequestContext,
    runId: string,
    update: {
      status: OperatorRunStatus;
      approvalId: string | null;
      handoverReason: string | null;
      trace: OperatorRunTrace;
    },
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`update ai.operator_runs set
          status = ${update.status},
          approval_id = ${update.approvalId}::uuid,
          handover_reason = ${update.handoverReason},
          trace = ${JSON.stringify(update.trace)}::jsonb,
          completed_at = now()
        where id = ${runId}::uuid`.execute(transaction);
    });
  }

  public async listRuns(
    context: TenantRequestContext,
    operatorId: string | undefined,
    limit: number,
  ): Promise<OperatorRunRecord[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = operatorId
        ? await sql<RunRow>`select * from ai.operator_runs
            where operator_id = ${operatorId}
            order by created_at desc limit ${limit}`.execute(transaction)
        : await sql<RunRow>`select * from ai.operator_runs
            order by created_at desc limit ${limit}`.execute(transaction);
      return result.rows.map((row) => this.toRecord(row));
    });
  }

  public async getRun(
    context: TenantRequestContext,
    runId: string,
  ): Promise<OperatorRunRecord | null> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<RunRow>`
        select * from ai.operator_runs where id = ${runId}::uuid`.execute(transaction);
      const row = result.rows[0];
      return row ? this.toRecord(row) : null;
    });
  }

  public async applyConfig(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: OperatorDefinition,
    config: TenantOperatorConfig,
  ): Promise<void> {
    await this.upsertConfig(transaction, context, definition, config);
    await sql`delete from ai.operator_tool_grants
      where operator_id = ${definition.id}`.execute(transaction);
    if (config.toolGrants !== null) {
      // One row per definition tool so an empty subset is representable.
      for (const grant of definition.allowedTools) {
        const enabled = config.toolGrants.some(
          (granted) => granted.toolId === grant.toolId && granted.toolVersion === grant.toolVersion,
        );
        await sql`insert into ai.operator_tool_grants (
            tenant_id, operator_id, tool_id, tool_version, enabled
          ) values (
            ${context.tenantId}::uuid, ${definition.id}, ${grant.toolId},
            ${grant.toolVersion}, ${enabled}
          )`.execute(transaction);
      }
    }
    await sql`delete from ai.operator_knowledge_collections
      where operator_id = ${definition.id}`.execute(transaction);
    for (const collectionId of config.knowledgeCollectionIds) {
      await sql`insert into ai.operator_knowledge_collections (
          tenant_id, operator_id, collection_id
        ) values (
          ${context.tenantId}::uuid, ${definition.id}, ${collectionId}::uuid
        )`.execute(transaction);
    }
  }

  public async applyKillSwitch(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: OperatorDefinition,
    current: TenantOperatorConfig,
    on: boolean,
  ): Promise<void> {
    await this.upsertConfig(transaction, context, definition, {
      ...current,
      killSwitch: on,
      configured: true,
    });
  }

  public async applyTenantKillSwitch(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    on: boolean,
  ): Promise<void> {
    await sql`insert into ai.operator_tenant_controls (
        tenant_id, kill_switch, updated_by_user_id
      ) values (
        ${context.tenantId}::uuid, ${on}, ${context.actorId}::uuid
      )
      on conflict (tenant_id) do update set
        kill_switch = excluded.kill_switch,
        updated_by_user_id = excluded.updated_by_user_id`.execute(transaction);
  }

  private async upsertConfig(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: OperatorDefinition,
    config: TenantOperatorConfig,
  ): Promise<void> {
    await sql`insert into ai.operator_configs (
        tenant_id, operator_id, operator_version, mode, kill_switch,
        channel_trigger_enabled, min_confidence,
        daily_run_cap, hourly_run_cap, daily_cost_cap_minor, cap_currency,
        max_proposals_per_run, max_output_tokens, configured_by_user_id
      ) values (
        ${context.tenantId}::uuid, ${definition.id}, ${definition.version},
        ${config.mode}, ${config.killSwitch},
        ${config.channelTriggerEnabled}, ${config.minConfidence},
        ${config.caps.dailyRunCap},
        ${config.caps.hourlyRunCap}, ${config.caps.dailyCostCapMinor},
        ${config.caps.currency}, ${config.caps.maxProposalsPerRun},
        ${config.caps.maxOutputTokens}, ${context.actorId}::uuid
      )
      on conflict (tenant_id, operator_id) do update set
        operator_version = excluded.operator_version,
        mode = excluded.mode,
        kill_switch = excluded.kill_switch,
        channel_trigger_enabled = excluded.channel_trigger_enabled,
        min_confidence = excluded.min_confidence,
        daily_run_cap = excluded.daily_run_cap,
        hourly_run_cap = excluded.hourly_run_cap,
        daily_cost_cap_minor = excluded.daily_cost_cap_minor,
        cap_currency = excluded.cap_currency,
        max_proposals_per_run = excluded.max_proposals_per_run,
        max_output_tokens = excluded.max_output_tokens,
        configured_by_user_id = excluded.configured_by_user_id`.execute(transaction);
  }

  private toRecord(row: RunRow): OperatorRunRecord {
    return {
      id: row.id,
      operatorId: row.operator_id,
      operatorVersion: row.operator_version,
      mode: row.mode,
      status: row.status,
      inputHash: row.input_hash,
      inputExcerpt: row.input_excerpt,
      answerExcerpt: row.answer_excerpt,
      provider: row.provider,
      modelId: row.model_id,
      providerFake: row.provider_fake,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      estimatedCostMinor:
        row.estimated_cost_minor === null ? null : Number(row.estimated_cost_minor),
      costCurrency: row.cost_currency,
      handoverReason: row.handover_reason,
      approvalId: row.approval_id,
      confidence: row.confidence === null ? null : Number(row.confidence),
      conversationId: row.conversation_id,
      triggerMessageId: row.trigger_message_id,
      trace: row.trace,
      correlationId: row.correlation_id,
      actorUserId: row.actor_user_id,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  }
}
