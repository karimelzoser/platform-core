import { deriveTraceId } from '@platform/observability';
import { commandObserver } from './observability.js';
import { randomUUID } from 'node:crypto';
import {
  advanceAutomationRun,
  automationDefinitionPermissions,
  automationTrigger,
  initialAutomationRunState,
  validateAutomationDefinition,
  type AutomationContext,
  type AutomationDefinition,
  type AutomationRunState,
} from '@platform/automation';
import { CommandAuthorizer, OpaClient } from '@platform/authorization';
import { CommandExecutor, type TenantRequestContext } from '@platform/command-execution';
import { eventEnvelopeSchema, type EventEnvelope } from '@platform/contracts';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import { AckPolicy, DeliverPolicy, StringCodec, type NatsConnection } from 'nats';
import { executeAutomationAction } from './automation-actions.js';
import { COORDINATION_MAX_DELIVER, handleCoordinationFailure } from './coordination-support.js';

const codec = StringCodec();
const APPROVAL_RECHECK_MS = 60_000;

interface MatchedAutomation {
  automation_id: string;
  version_id: string;
  version_number: number;
  definition: AutomationDefinition;
}

interface RunRow {
  id: string;
  automation_id: string;
  version_id: string;
  version_number: number;
  trigger_event_type: string;
  resource_type: string;
  resource_id: string;
  correlation_id: string | null;
  status: string;
  context: AutomationContext;
  state: AutomationRunState;
  approval_id: string | null;
  definition: AutomationDefinition;
}

/**
 * Automation Studio runtime (workstream 4, first increment).
 *
 * Intake: a durable JetStream consumer on the committed-event stream. Only
 * catalog trigger event types are considered; matching enabled automations
 * get one durable run each, idempotent per (automation, version, event) via
 * the runs unique constraint, so duplicate delivery creates exactly one run.
 *
 * Execution: runs advance through the @platform/automation engine. Waits and
 * approval parks are resumed by a leased due-step processor
 * (automation.claim_due_runs) rather than a Temporal AutomationWorkflow this
 * increment — the processor/supervisor pattern already exists, run state is
 * a small serializable program counter, and the scheduler can be swapped for
 * Temporal later without changing definitions or step evidence. See
 * docs/AUTOMATION_STUDIO.md.
 *
 * Every action executes through CommandExecutor as the per-tenant automation
 * service identity (subject automation:<automation_id>, actorType SERVICE)
 * holding exactly the permissions the published definition needs — the same
 * RBAC/OPA/approval/idempotency/audit/outbox path as a human command.
 */
export class AutomationProcessor {
  private readonly commands: CommandExecutor;

  public constructor(
    private readonly database: PlatformDatabase,
    private readonly workerId: string,
    opaUrl: string,
    commands?: CommandExecutor,
  ) {
    this.commands =
      commands ??
      new CommandExecutor(
        database,
        new CommandAuthorizer(
          new OpaClient({
            endpoint: new URL('/v1/data/platform/authorization/decision', opaUrl),
          }),
        ),
        undefined,
        { observer: commandObserver },
      );
  }

  private serviceContext(
    tenantId: string,
    automationId: string,
    correlationId: string,
    permissions: readonly string[],
  ): TenantRequestContext {
    return {
      tenantId,
      actorId: null,
      subject: `automation:${automationId}`,
      requestId: `automation:${automationId}:${correlationId}`,
      correlationId,
      traceId: deriveTraceId(correlationId),
      actorType: 'SERVICE',
      permissions,
    };
  }

  /**
   * Creates runs for one committed event and advances them immediately.
   * Returns the run ids created (empty for non-trigger events, no matching
   * enabled automation, or a duplicate delivery).
   */
  public async handleEvent(event: EventEnvelope): Promise<string[]> {
    const trigger = automationTrigger(event.type);
    if (!trigger) return [];
    const context = this.serviceContext(event.tenantId, 'intake', event.id, [
      'automation.workflows.execute',
    ]);
    const created = await withTenantTransaction(this.database, context, async (transaction) => {
      const matched = await sql<MatchedAutomation>`select automation.id as automation_id,
          version.id as version_id, version.version_number, version.definition
        from automation.automations automation
        join automation.versions version
          on version.tenant_id = automation.tenant_id
          and version.id = automation.current_version_id
        where automation.status = 'ENABLED'
          and version.trigger_event_type = ${event.type}`.execute(transaction);
      const runIds: string[] = [];
      for (const match of matched.rows) {
        const { definition, errors } = validateAutomationDefinition(match.definition);
        if (!definition || errors.length > 0) continue;
        const snapshot = await this.resourceSnapshot(transaction, trigger.resourceType, event);
        const runContext: AutomationContext = { event: event.data, resource: snapshot };
        const runId = randomUUID();
        const inserted = await sql<{ id: string }>`insert into automation.runs (
            id, tenant_id, automation_id, version_id, version_number,
            trigger_event_id, trigger_event_type, resource_type, resource_id,
            correlation_id, status, context, state, next_step_at, lease_owner,
            lease_expires_at
          ) values (
            ${runId}::uuid, ${event.tenantId}::uuid, ${match.automation_id}::uuid,
            ${match.version_id}::uuid, ${match.version_number},
            ${event.id}::uuid, ${event.type}, ${event.resource.type}, ${event.resource.id},
            ${event.correlationId ?? null}, 'RUNNING',
            ${JSON.stringify(runContext)}::jsonb,
            ${JSON.stringify(initialAutomationRunState(definition))}::jsonb,
            now(), ${this.workerId}, now() + interval '5 minutes'
          )
          on conflict (tenant_id, automation_id, version_id, trigger_event_id) do nothing
          returning id`.execute(transaction);
        if (!inserted.rows[0]) continue;
        await sql`insert into platform.usage_records (
            tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
            source_type, source_id, resource_type, resource_id, correlation_id,
            causation_id, idempotency_key, bounded_metadata
          ) values (
            ${event.tenantId}::uuid, 'automation.run', 1, 1, 'run', now(),
            'AUTOMATION', ${runId}, 'automation.automation', ${match.automation_id},
            ${event.correlationId ?? event.id}, ${event.id},
            ${`automation:run:${runId}`},
            ${JSON.stringify({
              trigger_type: event.type,
              outcome: 'created',
              version: String(match.version_number),
            })}::jsonb
          ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
          transaction,
        );
        runIds.push(runId);
      }
      return runIds;
    });
    for (const runId of created) {
      await this.advanceRun(event.tenantId, runId);
    }
    return created;
  }

  /** Leased due-step processor batch; registered with the supervisor. */
  public async processDueBatch(batchSize = 50): Promise<number> {
    const claimed = await sql<{ id: string; tenant_id: string }>`
      select * from automation.claim_due_runs(${this.workerId}, ${batchSize})`.execute(
      this.database,
    );
    for (const run of claimed.rows) {
      await this.advanceRun(run.tenant_id, run.id);
    }
    return claimed.rows.length;
  }

  private async advanceRun(tenantId: string, runId: string): Promise<void> {
    const intakeContext = this.serviceContext(tenantId, 'runtime', runId, [
      'automation.workflows.execute',
    ]);
    const run = await withTenantTransaction(this.database, intakeContext, async (transaction) => {
      const result = await sql<RunRow>`select run.id, run.automation_id, run.version_id,
          run.version_number, run.trigger_event_type, run.resource_type, run.resource_id,
          run.correlation_id, run.status, run.context, run.state, run.approval_id,
          version.definition
        from automation.runs run
        join automation.versions version
          on version.tenant_id = run.tenant_id and version.id = run.version_id
        where run.id = ${runId}::uuid`.execute(transaction);
      return result.rows[0];
    });
    if (!run || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)) return;

    const { definition, errors } = validateAutomationDefinition(run.definition);
    if (!definition || errors.length > 0) {
      await this.finishRun(
        tenantId,
        run,
        'FAILED',
        `Stored definition is invalid: ${errors.join(' ')}`,
      );
      return;
    }

    // Approval park: only resume once a second person has decided. A
    // rejected/expired approval fails the run; it never executes the action.
    if (run.status === 'WAITING_APPROVAL' && run.approval_id) {
      const approvalStatus = await withTenantTransaction(
        this.database,
        intakeContext,
        async (transaction) => {
          const result = await sql<{ status: string }>`select status
            from policy.approval_requests where id = ${run.approval_id}::uuid`.execute(transaction);
          return result.rows[0]?.status;
        },
      );
      if (approvalStatus === 'REQUESTED') {
        await this.parkRun(
          tenantId,
          run,
          'WAITING_APPROVAL',
          new Date(Date.now() + APPROVAL_RECHECK_MS),
        );
        return;
      }
      if (approvalStatus !== 'APPROVED') {
        await this.finishRun(
          tenantId,
          run,
          'FAILED',
          `Approval ${run.approval_id} ended as ${approvalStatus ?? 'missing'}; the action was not executed.`,
        );
        return;
      }
    }

    const permissions = automationDefinitionPermissions(definition);
    const context = this.serviceContext(
      tenantId,
      run.automation_id,
      run.correlation_id ?? run.id,
      permissions,
    );
    const state = run.state;
    let sequence = await this.nextStepSequence(tenantId, runId);
    const result = await advanceAutomationRun(state, run.context, {
      executeAction: (input) =>
        executeAutomationAction({
          commands: this.commands,
          context,
          actionKey: input.action.key,
          inputs: input.inputs,
          runId,
          stepKey: input.stepKey,
          ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        }),
      recordStep: async (evidence) => {
        const current = sequence;
        sequence += 1;
        await withTenantTransaction(this.database, context, async (transaction) => {
          await sql`insert into automation.run_steps (
              tenant_id, run_id, sequence, step_key, kind, outcome, detail
            ) values (
              ${tenantId}::uuid, ${runId}::uuid, ${current}, ${evidence.stepKey},
              ${evidence.kind}, ${evidence.outcome}, ${JSON.stringify(evidence.detail)}::jsonb
            ) on conflict (tenant_id, run_id, sequence) do nothing`.execute(transaction);
        });
      },
      now: () => new Date(),
    });

    if (result.kind === 'completed') {
      await this.finishRun(tenantId, run, 'COMPLETED', null, state);
    } else if (result.kind === 'failed') {
      await this.finishRun(tenantId, run, 'FAILED', result.error, state);
    } else if (result.kind === 'waiting') {
      await this.parkRun(tenantId, run, 'WAITING', result.resumeAt, state);
    } else {
      await this.parkRun(
        tenantId,
        run,
        'WAITING_APPROVAL',
        new Date(Date.now() + APPROVAL_RECHECK_MS),
        state,
        result.approvalId,
      );
    }
  }

  private async nextStepSequence(tenantId: string, runId: string): Promise<number> {
    const context = this.serviceContext(tenantId, 'runtime', runId, [
      'automation.workflows.execute',
    ]);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{ next_sequence: number }>`select
          coalesce(max(sequence), 0) + 1 as next_sequence
        from automation.run_steps where run_id = ${runId}::uuid`.execute(transaction);
      return result.rows[0]?.next_sequence ?? 1;
    });
  }

  private async parkRun(
    tenantId: string,
    run: RunRow,
    status: 'WAITING' | 'WAITING_APPROVAL',
    nextStepAt: Date,
    state?: AutomationRunState,
    approvalId?: string,
  ): Promise<void> {
    const context = this.serviceContext(tenantId, run.automation_id, run.correlation_id ?? run.id, [
      'automation.workflows.execute',
    ]);
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`update automation.runs
        set status = ${status},
            next_step_at = ${nextStepAt},
            state = ${JSON.stringify(state ?? run.state)}::jsonb,
            approval_id = ${approvalId ?? run.approval_id}::uuid,
            lease_owner = null, lease_expires_at = null
        where id = ${run.id}::uuid
          and status in ('RUNNING', 'WAITING', 'WAITING_APPROVAL')`.execute(transaction);
    });
  }

  private async finishRun(
    tenantId: string,
    run: RunRow,
    status: 'COMPLETED' | 'FAILED',
    error: string | null,
    state?: AutomationRunState,
  ): Promise<void> {
    const context = this.serviceContext(tenantId, run.automation_id, run.correlation_id ?? run.id, [
      'automation.workflows.execute',
    ]);
    await withTenantTransaction(this.database, context, async (transaction) => {
      const updated = await sql<{ id: string }>`update automation.runs
        set status = ${status}, last_error = ${error}, finished_at = now(),
            next_step_at = null, lease_owner = null, lease_expires_at = null,
            state = ${JSON.stringify(state ?? run.state)}::jsonb
        where id = ${run.id}::uuid
          and status in ('RUNNING', 'WAITING', 'WAITING_APPROVAL')
        returning id`.execute(transaction);
      if (!updated.rows[0]) return;
      await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${tenantId}::uuid,
          ${status === 'COMPLETED' ? 'automation.run.completed' : 'automation.run.failed'},
          'automation', ${run.correlation_id}, ${run.id}, 'SERVICE',
          'automation.run', ${run.id},
          ${JSON.stringify({
            runId: run.id,
            automationId: run.automation_id,
            versionNumber: run.version_number,
            triggerEventType: run.trigger_event_type,
            ...(error ? { error } : {}),
          })}::jsonb,
          ${`automation:run:${run.id}:${status.toLowerCase()}`}
        ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
        transaction,
      );
    });
  }

  /** Typed snapshot of the referenced resource, frozen into the run context. */
  private async resourceSnapshot(
    transaction: PlatformTransaction,
    resourceType: string,
    event: EventEnvelope,
  ): Promise<Record<string, unknown>> {
    const resourceId = event.resource.id;
    switch (resourceType) {
      case 'ticket': {
        const result = await sql<{
          status: string;
          priority: string;
          assigned_to: string | null;
        }>`select status, priority, assigned_to from tickets.records
          where id = ${resourceId}::uuid`.execute(transaction);
        const row = result.rows[0];
        return row
          ? { status: row.status, priority: row.priority, assignedTo: row.assigned_to }
          : {};
      }
      case 'sales.lead': {
        const result = await sql<{
          status: string;
          score: number;
          qualification_grade: string;
          source: string;
        }>`select status, score, qualification_grade, source from sales.leads
          where id = ${resourceId}::uuid`.execute(transaction);
        const row = result.rows[0];
        return row
          ? {
              status: row.status,
              score: row.score,
              qualificationGrade: row.qualification_grade,
              source: row.source,
            }
          : {};
      }
      case 'messaging.conversation': {
        const result = await sql<{
          status: string;
          channel: string;
          mode: string;
          assigned_to: string | null;
        }>`select status, channel, mode, assigned_to from messaging.conversations
          where id = ${resourceId}::uuid`.execute(transaction);
        const row = result.rows[0];
        return row
          ? {
              status: row.status,
              channel: row.channel,
              mode: row.mode,
              assignedTo: row.assigned_to,
            }
          : {};
      }
      case 'campaigns.campaign': {
        const result = await sql<{ status: string; channel: string }>`
          select status, channel from campaigns.campaigns
          where id = ${resourceId}::uuid`.execute(transaction);
        const row = result.rows[0];
        return row ? { status: row.status, channel: row.channel } : {};
      }
      default:
        return {};
    }
  }
}

/**
 * Durable JetStream consumer feeding committed events to the processor.
 * Subjects are platform.<event_type>.v<version>; automation triggers span
 * several families, so the consumer takes platform.> and acks non-trigger
 * events immediately. Run creation is idempotent, so redelivery is safe.
 */
export async function startAutomationConsumer(options: {
  processor: AutomationProcessor;
  nats: NatsConnection;
}): Promise<{ ready(): boolean; close(): Promise<void> }> {
  const manager = await options.nats.jetstreamManager();
  const durable = 'platform-automation-v1';
  try {
    await manager.consumers.info('PLATFORM_EVENTS', durable);
  } catch {
    await manager.consumers.add('PLATFORM_EVENTS', {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: 'platform.>',
      max_deliver: COORDINATION_MAX_DELIVER,
      ack_wait: 30_000_000_000,
    });
  }
  const consumer = await options.nats.jetstream().consumers.get('PLATFORM_EVENTS', durable);
  const messages = await consumer.consume({ max_messages: 10 });
  let failed = false;
  const consumption = (async () => {
    for await (const message of messages) {
      try {
        const event = eventEnvelopeSchema.parse(JSON.parse(codec.decode(message.data)) as unknown);
        if (automationTrigger(event.type)) {
          await options.processor.handleEvent(event);
        }
        message.ack();
      } catch (error) {
        handleCoordinationFailure('automation', message, error);
      }
    }
  })();
  void consumption.catch(() => {
    failed = true;
  });
  return {
    ready: () => !failed,
    close: async () => {
      messages.stop();
      await consumption;
    },
  };
}
