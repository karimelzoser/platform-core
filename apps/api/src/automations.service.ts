import { randomUUID } from 'node:crypto';
import {
  AUTOMATION_ACTIONS,
  AUTOMATION_TRIGGERS,
  automationDefinitionPermissions,
  simulateAutomationRun,
  validateAutomationDefinition,
  type AutomationDefinition,
  type AutomationSimulationResult,
} from '@platform/automation';
import {
  CommandExecutor,
  requestFingerprint,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { z } from 'zod';

const uuidSchema = z.guid();
const draftInputSchema = z.object({
  name: z.string().trim().min(1).max(240),
  description: z.string().trim().max(2000).optional(),
  definition: z.unknown(),
});
export type AutomationDraftInput = z.infer<typeof draftInputSchema>;

export class AutomationsInvariantError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'AutomationsInvariantError';
  }
}

interface AutomationRow {
  id: string;
  name: string;
  description: string | null;
  status: string;
  draft_definition: AutomationDefinition;
  draft_trigger_event_type: string;
  current_version_id: string | null;
  current_version_number: number | null;
  current_version_trigger_event_type?: string | null;
  created_at: Date;
  updated_at: Date;
}

function automationView(row: AutomationRow) {
  return {
    automationId: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    draftDefinition: row.draft_definition,
    draftTriggerEventType: row.draft_trigger_event_type,
    currentVersionId: row.current_version_id,
    currentVersionNumber: row.current_version_number,
    currentVersionTriggerEventType: row.current_version_trigger_event_type ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Automation Studio API service. Drafts may be invalid while being edited
 * (validation errors are returned, not hidden); publishing is the gate: the
 * definition must validate clean against the trigger/action catalogs and the
 * publisher must personally hold every action permission in it, because the
 * automation service identity will later execute with exactly those
 * permissions. Publish is HIGH risk, so CommandExecutor routes it through
 * the digest-bound approval flow like every other HIGH command.
 */
export class AutomationsService {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
  ) {}

  /** Trigger/action catalogs the builder UI renders; no tenant data. */
  public catalog() {
    return { triggers: AUTOMATION_TRIGGERS, actions: AUTOMATION_ACTIONS };
  }

  /** Plain validation errors for a candidate definition; never throws. */
  public validate(definition: unknown): { valid: boolean; errors: string[] } {
    const { errors } = validateAutomationDefinition(definition);
    return { valid: errors.length === 0, errors };
  }

  /**
   * Side-effect-free test-run (workstream 6). Resolves the definition from
   * exactly one source (a raw candidate definition, an automation's draft,
   * its published version, or a specific version) with read-only selects,
   * then drives the shared engine with mock ports via
   * `simulateAutomationRun`. Nothing is persisted — no run row, step
   * evidence, audit, outbox event, usage unit or approval — and no command
   * executes; the returned trace is the only artifact, and keeping it is
   * the caller's choice.
   */
  public async testRun(
    context: TenantRequestContext,
    input: {
      definition?: unknown;
      automationId?: string;
      source?: string;
      versionId?: string;
      values?: unknown;
      now?: string;
    },
  ): Promise<
    AutomationSimulationResult & {
      traceDigest: string;
      source: {
        type: 'definition' | 'draft' | 'published' | 'version';
        automationId?: string;
        versionId?: string;
        versionNumber?: number;
      };
    }
  > {
    const sources = [
      input.definition !== undefined,
      input.automationId !== undefined,
      input.versionId !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      throw new AutomationsInvariantError(
        'A test run needs exactly one of: definition, automationId or versionId.',
      );
    }
    if (
      input.values !== undefined &&
      (input.values === null || Array.isArray(input.values) || typeof input.values !== 'object')
    ) {
      throw new AutomationsInvariantError('Test values must be an object keyed by field name.');
    }
    const values = input.values as Record<string, unknown> | undefined;
    let definition: unknown = input.definition;
    let source: {
      type: 'definition' | 'draft' | 'published' | 'version';
      automationId?: string;
      versionId?: string;
      versionNumber?: number;
    } = { type: 'definition' };
    if (input.versionId !== undefined) {
      const versionId = uuidSchema.parse(input.versionId);
      const row = await withTenantTransaction(this.database, context, async (transaction) => {
        const result = await sql<{
          id: string;
          automation_id: string;
          version_number: number;
          definition: AutomationDefinition;
        }>`select id, automation_id, version_number, definition
          from automation.versions where id = ${versionId}::uuid`.execute(transaction);
        return result.rows[0];
      });
      if (!row) throw new AutomationsInvariantError('Automation version was not found');
      definition = row.definition;
      source = {
        type: 'version',
        automationId: row.automation_id,
        versionId: row.id,
        versionNumber: row.version_number,
      };
    } else if (input.automationId !== undefined) {
      const automationId = uuidSchema.parse(input.automationId);
      const wanted = input.source ?? 'draft';
      if (wanted !== 'draft' && wanted !== 'published') {
        throw new AutomationsInvariantError('Test source must be "draft" or "published".');
      }
      const row = await withTenantTransaction(this.database, context, async (transaction) => {
        const result = await sql<{
          draft_definition: AutomationDefinition;
          status: string;
          current_version_id: string | null;
          current_version_number: number | null;
          published_definition: AutomationDefinition | null;
        }>`select automation.draft_definition, automation.status,
            automation.current_version_id, automation.current_version_number,
            version.definition as published_definition
          from automation.automations automation
          left join automation.versions version
            on version.tenant_id = automation.tenant_id
            and version.id = automation.current_version_id
          where automation.id = ${automationId}::uuid`.execute(transaction);
        return result.rows[0];
      });
      if (!row) throw new AutomationsInvariantError('Automation was not found');
      if (wanted === 'published') {
        if (!row.published_definition || !row.current_version_id) {
          throw new AutomationsInvariantError(
            'This automation has no published version to test yet. Test the draft instead.',
          );
        }
        definition = row.published_definition;
        source = {
          type: 'published',
          automationId,
          versionId: row.current_version_id,
          ...(row.current_version_number !== null
            ? { versionNumber: row.current_version_number }
            : {}),
        };
      } else {
        definition = row.draft_definition;
        source = { type: 'draft', automationId };
      }
    }
    const simulation = await simulateAutomationRun({
      definition,
      ...(values !== undefined ? { values } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    const traceDigest = requestFingerprint({
      kind: 'automation-test-run',
      source: source as unknown as Record<string, unknown>,
      definition: (definition ?? null) as unknown,
      values: (values ?? {}) as unknown,
      now: input.now ?? null,
      outcome: simulation.outcome,
      trace: simulation.trace.map((step) => ({
        stepKey: step.stepKey,
        kind: step.kind,
        outcome: step.outcome,
        plain: step.plain,
      })) as unknown as Record<string, unknown>[],
      wouldExecute: simulation.wouldExecute as unknown as Record<string, unknown>[],
    } as unknown as Record<string, unknown>);
    return { ...simulation, traceDigest, source };
  }

  public async list(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const automations = await sql<AutomationRow>`select automation.id, automation.name,
          automation.description, automation.status, automation.draft_definition,
          automation.draft_trigger_event_type, automation.current_version_id,
          automation.current_version_number,
          version.trigger_event_type as current_version_trigger_event_type,
          automation.created_at, automation.updated_at
        from automation.automations automation
        left join automation.versions version
          on version.tenant_id = automation.tenant_id
          and version.id = automation.current_version_id
        where automation.status <> 'ARCHIVED'
        order by automation.updated_at desc, automation.id
        limit 200`.execute(transaction);
      const runs = await sql<{
        id: string;
        automation_id: string;
        automation_name: string;
        version_number: number;
        trigger_event_type: string;
        resource_type: string;
        resource_id: string;
        status: string;
        last_error: string | null;
        started_at: Date;
        finished_at: Date | null;
      }>`select run.id, run.automation_id, automation.name as automation_name,
          run.version_number, run.trigger_event_type, run.resource_type,
          run.resource_id, run.status, run.last_error, run.started_at, run.finished_at
        from automation.runs run
        join automation.automations automation
          on automation.tenant_id = run.tenant_id and automation.id = run.automation_id
        order by run.created_at desc, run.id
        limit 100`.execute(transaction);
      return {
        automations: automations.rows.map(automationView),
        runs: runs.rows.map((row) => ({
          runId: row.id,
          automationId: row.automation_id,
          automationName: row.automation_name,
          versionNumber: row.version_number,
          triggerEventType: row.trigger_event_type,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          status: row.status,
          lastError: row.last_error,
          startedAt: row.started_at.toISOString(),
          finishedAt: row.finished_at?.toISOString() ?? null,
        })),
      };
    });
  }

  public async get(context: TenantRequestContext, automationIdInput: string) {
    const automationId = uuidSchema.parse(automationIdInput);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const automation = await sql<AutomationRow>`select id, name, description, status,
          draft_definition, draft_trigger_event_type, current_version_id,
          current_version_number, created_at, updated_at
        from automation.automations where id = ${automationId}::uuid`.execute(transaction);
      const row = automation.rows[0];
      if (!row) throw new AutomationsInvariantError('Automation was not found');
      const versions = await sql<{
        id: string;
        version_number: number;
        trigger_event_type: string;
        definition_hash: string;
        published_at: Date;
      }>`select id, version_number, trigger_event_type, definition_hash, published_at
        from automation.versions
        where automation_id = ${automationId}::uuid
        order by version_number desc
        limit 50`.execute(transaction);
      return {
        automation: automationView(row),
        versions: versions.rows.map((version) => ({
          versionId: version.id,
          versionNumber: version.version_number,
          triggerEventType: version.trigger_event_type,
          definitionHash: version.definition_hash,
          publishedAt: version.published_at.toISOString(),
        })),
      };
    });
  }

  /** Runs with their append-only step evidence, newest first. */
  public async listRuns(context: TenantRequestContext, automationIdInput?: string) {
    const automationId = automationIdInput ? uuidSchema.parse(automationIdInput) : null;
    return withTenantTransaction(this.database, context, async (transaction) => {
      const runs = await sql<{
        id: string;
        automation_id: string;
        version_number: number;
        trigger_event_type: string;
        resource_type: string;
        resource_id: string;
        status: string;
        approval_id: string | null;
        last_error: string | null;
        started_at: Date;
        finished_at: Date | null;
      }>`select id, automation_id, version_number, trigger_event_type, resource_type,
          resource_id, status, approval_id, last_error, started_at, finished_at
        from automation.runs
        where (${automationId}::uuid is null or automation_id = ${automationId}::uuid)
        order by created_at desc, id
        limit 100`.execute(transaction);
      const runIds = runs.rows.map((row) => row.id);
      const steps =
        runIds.length === 0
          ? { rows: [] as never[] }
          : await sql<{
              run_id: string;
              sequence: number;
              step_key: string;
              kind: string;
              outcome: string;
              detail: Record<string, unknown>;
              created_at: Date;
            }>`select run_id, sequence, step_key, kind, outcome, detail, created_at
              from automation.run_steps
              where run_id = any(${runIds}::uuid[])
              order by run_id, sequence`.execute(transaction);
      const stepsByRun = new Map<string, unknown[]>();
      for (const step of steps.rows) {
        const list = stepsByRun.get(step.run_id) ?? [];
        list.push({
          sequence: step.sequence,
          stepKey: step.step_key,
          kind: step.kind,
          outcome: step.outcome,
          detail: step.detail,
          createdAt: step.created_at.toISOString(),
        });
        stepsByRun.set(step.run_id, list);
      }
      return {
        runs: runs.rows.map((row) => ({
          runId: row.id,
          automationId: row.automation_id,
          versionNumber: row.version_number,
          triggerEventType: row.trigger_event_type,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          status: row.status,
          approvalId: row.approval_id,
          lastError: row.last_error,
          startedAt: row.started_at.toISOString(),
          finishedAt: row.finished_at?.toISOString() ?? null,
          steps: stepsByRun.get(row.id) ?? [],
        })),
      };
    });
  }

  public async createDraft(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: AutomationDraftInput,
  ): Promise<CommandResult<{ automationId: string; status: string; errors: string[] }>> {
    const validated = draftInputSchema.parse(input);
    const { definition, errors } = validateAutomationDefinition(validated.definition);
    if (!definition) {
      throw new AutomationsInvariantError(`Definition is not valid: ${errors.join(' ')}`);
    }
    const automationId = randomUUID();
    return this.commands.execute(
      {
        action: 'automation.automation.create',
        permission: 'automation.workflows.create',
        risk: 'MEDIUM',
        resource: () => ({ type: 'automation.automation', id: automationId }),
        resourceIdentity: 'generated',
        event: {
          type: 'automation.automation.created',
          data: () => ({ automationId, triggerEventType: definition.trigger.eventType }),
        },
        audit: {
          afterState: () => ({ automationId, name: validated.name, valid: errors.length === 0 }),
        },
        execute: async (transaction) => {
          await sql`insert into automation.automations (
              id, tenant_id, name, description, status, draft_definition,
              draft_trigger_event_type, created_by_user_id
            ) values (
              ${automationId}::uuid, ${context.tenantId}::uuid, ${validated.name},
              ${validated.description ?? null}, 'DRAFT',
              ${JSON.stringify(definition)}::jsonb, ${definition.trigger.eventType},
              ${context.actorId}::uuid
            )`.execute(transaction);
          return { automationId, status: 'DRAFT', errors };
        },
      },
      { context, input: { name: validated.name, definition }, idempotencyKey },
    );
  }

  public async updateDraft(
    context: TenantRequestContext,
    idempotencyKey: string,
    automationIdInput: string,
    input: AutomationDraftInput,
  ): Promise<CommandResult<{ automationId: string; errors: string[] }>> {
    const automationId = uuidSchema.parse(automationIdInput);
    const validated = draftInputSchema.parse(input);
    const { definition, errors } = validateAutomationDefinition(validated.definition);
    if (!definition) {
      throw new AutomationsInvariantError(`Definition is not valid: ${errors.join(' ')}`);
    }
    return this.commands.execute(
      {
        action: 'automation.automation.update',
        permission: 'automation.workflows.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'automation.automation', id: automationId }),
        event: {
          type: 'automation.automation.updated',
          data: () => ({ automationId, triggerEventType: definition.trigger.eventType }),
        },
        audit: {
          afterState: () => ({ automationId, name: validated.name, valid: errors.length === 0 }),
        },
        execute: async (transaction) => {
          const updated = await sql<{ id: string }>`update automation.automations
            set name = ${validated.name},
                description = ${validated.description ?? null},
                draft_definition = ${JSON.stringify(definition)}::jsonb,
                draft_trigger_event_type = ${definition.trigger.eventType}
            where id = ${automationId}::uuid and status <> 'ARCHIVED'
            returning id`.execute(transaction);
          if (!updated.rows[0]) throw new AutomationsInvariantError('Automation was not found');
          return { automationId, errors };
        },
      },
      { context, input: { automationId, name: validated.name, definition }, idempotencyKey },
    );
  }

  /**
   * Publishes the current draft as the next immutable version and enables it.
   * HIGH risk: without a decided approval the executor persists an approval
   * request and throws ApprovalRequiredError (HTTP 202 at the controller).
   * The approval digest binds the exact definition hash, so approving one
   * draft can never publish a changed one.
   */
  public async publish(
    context: TenantRequestContext,
    idempotencyKey: string,
    automationIdInput: string,
    approvalId?: string,
  ): Promise<
    CommandResult<{
      automationId: string;
      versionId: string;
      versionNumber: number;
      status: string;
    }>
  > {
    const automationId = uuidSchema.parse(automationIdInput);
    const draft = await withTenantTransaction(this.database, context, async (transaction) => {
      const row = await sql<{ draft_definition: AutomationDefinition; status: string }>`
        select draft_definition, status from automation.automations
        where id = ${automationId}::uuid`.execute(transaction);
      return row.rows[0];
    });
    if (!draft) throw new AutomationsInvariantError('Automation was not found');
    if (draft.status === 'ARCHIVED') throw new AutomationsInvariantError('Automation is archived');
    const { definition, errors } = validateAutomationDefinition(draft.draft_definition);
    if (!definition || errors.length > 0) {
      throw new AutomationsInvariantError(
        `This automation cannot be published yet: ${errors.join(' ')}`,
      );
    }
    const missing = automationDefinitionPermissions(definition).filter(
      (permission) =>
        permission !== 'automation.workflows.execute' && !context.permissions.includes(permission),
    );
    if (missing.length > 0) {
      throw new AutomationsInvariantError(
        `You cannot publish this automation because you do not hold: ${missing.join(', ')}. ` +
          'The automation would run with those permissions, so the publisher must hold them first.',
      );
    }
    const definitionHash = requestFingerprint(definition as unknown as Record<string, unknown>);
    const versionId = randomUUID();
    return this.commands.execute(
      {
        action: 'automation.automation.publish',
        permission: 'automation.workflows.publish',
        risk: 'HIGH',
        resource: () => ({ type: 'automation.automation', id: automationId }),
        event: {
          type: 'automation.automation.published',
          data: (_input, result) => ({
            automationId,
            versionId: result.versionId,
            versionNumber: result.versionNumber,
            triggerEventType: definition.trigger.eventType,
          }),
        },
        audit: {
          afterState: (_input, result) => ({
            automationId,
            versionNumber: result.versionNumber,
            definitionHash,
          }),
        },
        execute: async (transaction) => {
          // Re-read inside the command transaction: the draft that gets
          // frozen must be the one the approval digest bound.
          const current = await sql<{ draft_definition: AutomationDefinition; status: string }>`
            select draft_definition, status from automation.automations
            where id = ${automationId}::uuid for update`.execute(transaction);
          const row = current.rows[0];
          if (!row || row.status === 'ARCHIVED') {
            throw new AutomationsInvariantError('Automation was not found');
          }
          const currentHash = requestFingerprint(
            row.draft_definition as unknown as Record<string, unknown>,
          );
          if (currentHash !== definitionHash) {
            throw new AutomationsInvariantError(
              'The draft changed after approval was requested. Review it and publish again.',
            );
          }
          const next = await sql<{ next_version: number }>`select
              coalesce(max(version_number), 0) + 1 as next_version
            from automation.versions where automation_id = ${automationId}::uuid`.execute(
            transaction,
          );
          const versionNumber = next.rows[0]?.next_version ?? 1;
          await sql`insert into automation.versions (
              id, tenant_id, automation_id, version_number, definition,
              trigger_event_type, definition_hash, published_by_user_id
            ) values (
              ${versionId}::uuid, ${context.tenantId}::uuid, ${automationId}::uuid,
              ${versionNumber}, ${JSON.stringify(definition)}::jsonb,
              ${definition.trigger.eventType}, ${definitionHash}, ${context.actorId}::uuid
            )`.execute(transaction);
          await sql`update automation.automations
            set status = 'ENABLED', current_version_id = ${versionId}::uuid,
                current_version_number = ${versionNumber}
            where id = ${automationId}::uuid`.execute(transaction);
          return { automationId, versionId, versionNumber, status: 'ENABLED' };
        },
      },
      {
        context,
        input: { automationId, definitionHash },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async setEnabled(
    context: TenantRequestContext,
    idempotencyKey: string,
    automationIdInput: string,
    enabled: boolean,
  ): Promise<CommandResult<{ automationId: string; status: string }>> {
    const automationId = uuidSchema.parse(automationIdInput);
    const status = enabled ? 'ENABLED' : 'DISABLED';
    return this.commands.execute(
      {
        action: enabled ? 'automation.automation.enable' : 'automation.automation.disable',
        permission: 'automation.workflows.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'automation.automation', id: automationId }),
        event: {
          type: enabled ? 'automation.automation.enabled' : 'automation.automation.disabled',
          data: () => ({ automationId, status }),
        },
        audit: { afterState: () => ({ automationId, status }) },
        execute: async (transaction) => {
          const updated = await sql<{ id: string }>`update automation.automations
            set status = ${status}
            where id = ${automationId}::uuid
              and status <> 'ARCHIVED'
              and (${enabled} = false or current_version_id is not null)
            returning id`.execute(transaction);
          if (!updated.rows[0]) {
            throw new AutomationsInvariantError(
              enabled ? 'Publish this automation before enabling it.' : 'Automation was not found',
            );
          }
          return { automationId, status };
        },
      },
      { context, input: { automationId, enabled }, idempotencyKey },
    );
  }

  /**
   * Tenant-wide automation pause (Admin Control Center, workstream 16):
   * one HIGH canonical command disables every ENABLED automation in the
   * tenant, audited with the exact paused ids. There is deliberately no
   * global resume — which automations were disabled before the pause is
   * not recorded as a set, so re-enabling stays a per-automation choice
   * through setEnabled. Running runs are not cancelled here; run
   * cancellation stays on its own command.
   */
  public async pauseAll(
    context: TenantRequestContext,
    idempotencyKey: string,
    approvalId?: string,
  ): Promise<CommandResult<{ pausedCount: number; automationIds: string[] }>> {
    return this.commands.execute(
      {
        action: 'automation.automations.pause_all',
        permission: 'automation.workflows.publish',
        risk: 'HIGH',
        resource: () => ({ type: 'automation.tenant', id: context.tenantId }),
        event: {
          type: 'automation.automations.paused_all',
          data: (_input, result) => result,
          dedupeKey: () => `automation:pause-all:${idempotencyKey}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const updated = await sql<{ id: string }>`
            update automation.automations
            set status = 'DISABLED', updated_at = now()
            where tenant_id = ${context.tenantId}::uuid and status = 'ENABLED'
            returning id
          `.execute(transaction);
          const automationIds = updated.rows.map((row) => row.id).sort();
          return { pausedCount: automationIds.length, automationIds };
        },
      },
      {
        context,
        input: { scope: 'tenant' },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }
}
