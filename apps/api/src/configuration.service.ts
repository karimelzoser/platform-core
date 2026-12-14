import { randomUUID } from 'node:crypto';
import {
  CommandExecutor,
  derivedIdempotencyKey,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { z } from 'zod';
import { AutomationsService } from './automations.service.js';
import {
  buildRollbackPlan,
  compileConfiguration,
  diffConfiguration,
  type CompiledConfiguration,
  type ConfigurationItem,
  type ConfigurationPlanStep,
  type CurrentConfigurationState,
} from './configuration-compiler.js';
import {
  parseConfigurationSnapshot,
  simulateConfiguration,
  type ConfigurationSimulation,
} from './configuration-simulation.js';
import { IdentityService } from './identity.service.js';
import { OnboardingService } from './onboarding.service.js';

const uuidSchema = z.guid();
const nameSchema = z.string().trim().min(1).max(240);
const descriptionSchema = z.string().trim().max(2000).optional();

export class ConfigurationInvariantError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ConfigurationInvariantError';
  }
}

interface BlueprintRow {
  id: string;
  name: string;
  description: string | null;
  version: number;
  status: string;
  items: ConfigurationItem[];
  items_digest: string;
  validation: { errors: string[]; warnings: string[] };
  created_at: Date;
  updated_at: Date;
}

interface BundleRow {
  id: string;
  name: string;
  version: number;
  status: string;
  source_blueprint_id: string | null;
  source_blueprint_version: number | null;
  parent_bundle_id: string | null;
  compiler_version: number;
  items: ConfigurationItem[];
  compiled_plan: ConfigurationPlanStep[];
  plan_digest: string;
  validation: { errors: string[]; warnings: string[] };
  applied_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function blueprintView(row: BlueprintRow) {
  return {
    blueprintId: row.id,
    name: row.name,
    description: row.description,
    version: row.version,
    status: row.status,
    items: row.items,
    validation: row.validation,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function bundleView(row: BundleRow) {
  return {
    bundleId: row.id,
    name: row.name,
    version: row.version,
    status: row.status,
    sourceBlueprintId: row.source_blueprint_id,
    sourceBlueprintVersion: row.source_blueprint_version,
    parentBundleId: row.parent_bundle_id,
    compilerVersion: row.compiler_version,
    items: row.items,
    plan: row.compiled_plan,
    validation: row.validation,
    appliedAt: row.applied_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface ConfigurationStepOutcome {
  sequence: number;
  kind: string;
  action: string;
  outcome: 'applied' | 'failed' | 'not_attempted';
  detail?: string;
}

/**
 * Configuration compiler API service. Bundles/blueprints are immutable
 * versions; compile/validate/diff are pure (configuration-compiler.ts);
 * apply is a HIGH digest-bound command whose steps run only through the
 * canonical owning services (identity/onboarding/automations), each with a
 * deterministic idempotency key derived from bundle + plan digest + step, so
 * retrying a partially failed apply replays finished steps instead of
 * re-running them. A failed step stops the plan, is recorded in append-only
 * apply evidence, and marks the bundle FAILED — never silently APPLIED.
 */
export class ConfigurationService {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly identity: IdentityService,
    private readonly onboarding: OnboardingService,
    private readonly automations: AutomationsService,
  ) {}

  /** Pure compile preview; no tenant data, never throws. */
  public compile(items: unknown): CompiledConfiguration {
    return compileConfiguration(items);
  }

  /**
   * Side-effect-free apply-plan preview (workstream 6). Resolves items from
   * exactly one source (raw items, a saved bundle, or a blueprint) and the
   * comparison state from a synthetic snapshot or read-only current-state
   * selects, then runs the pure simulator. This method never calls the
   * command executor and issues no writes: no bundle/blueprint row, audit,
   * outbox event or approval is created by previewing.
   */
  public async simulate(
    context: TenantRequestContext,
    input: {
      items?: unknown;
      bundleId?: string;
      blueprintId?: string;
      currentState?: unknown;
    },
  ): Promise<ConfigurationSimulation> {
    const sources = [
      input.items !== undefined,
      input.bundleId !== undefined,
      input.blueprintId !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      throw new ConfigurationInvariantError(
        'Preview needs exactly one of: items, bundleId or blueprintId.',
      );
    }
    let items = input.items;
    let source: ConfigurationSimulation['source'] = { type: 'items' };
    if (input.bundleId !== undefined) {
      const bundleId = uuidSchema.parse(input.bundleId);
      const bundle = await withTenantTransaction(this.database, context, (transaction) =>
        this.loadBundle(transaction, bundleId),
      );
      items = bundle.items;
      source = {
        type: 'bundle',
        id: bundle.id,
        version: bundle.version,
        status: bundle.status,
      };
    } else if (input.blueprintId !== undefined) {
      const blueprintId = uuidSchema.parse(input.blueprintId);
      const blueprint = await withTenantTransaction(this.database, context, async (transaction) => {
        const result = await sql<BlueprintRow>`select id, name, description, version, status,
              items, items_digest, validation, created_at, updated_at
            from configuration.blueprints where id = ${blueprintId}::uuid`.execute(transaction);
        return result.rows[0];
      });
      if (!blueprint) throw new ConfigurationInvariantError('Blueprint was not found');
      items = blueprint.items;
      source = {
        type: 'blueprint',
        id: blueprint.id,
        version: blueprint.version,
        status: blueprint.status,
      };
    }
    let current: CurrentConfigurationState;
    if (input.currentState !== undefined) {
      const parsed = parseConfigurationSnapshot(input.currentState);
      if (!parsed.state) throw new ConfigurationInvariantError(parsed.errors.join(' '));
      current = parsed.state;
    } else {
      const compiled = compileConfiguration(items);
      current = await withTenantTransaction(this.database, context, (transaction) =>
        this.readCurrentState(
          transaction,
          context,
          compiled.items
            .filter((item) => item.kind === 'automation_draft')
            .map((item) => item.automationId),
        ),
      );
    }
    return simulateConfiguration({
      items,
      current,
      permissions: context.permissions,
      source,
    });
  }

  public async list(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const blueprints = await sql<BlueprintRow>`select id, name, description, version, status,
          items, items_digest, validation, created_at, updated_at
        from configuration.blueprints
        order by name, version desc
        limit 100`.execute(transaction);
      const bundles = await sql<BundleRow>`select id, name, version, status,
          source_blueprint_id, source_blueprint_version, parent_bundle_id,
          compiler_version, items, compiled_plan, plan_digest, validation,
          applied_at, created_at, updated_at
        from configuration.bundles
        order by version desc
        limit 100`.execute(transaction);
      const current = await this.readCurrentState(transaction, context, []);
      const automationRows = await sql<{
        id: string;
        name: string;
        status: string;
        draft_definition: unknown;
        description: string | null;
      }>`select id, name, status, draft_definition, description
        from automation.automations
        where status <> 'ARCHIVED'
        order by updated_at desc, id
        limit 100`.execute(transaction);
      return {
        blueprints: blueprints.rows.map(blueprintView),
        bundles: bundles.rows.map(bundleView),
        current: {
          businessProfile: current.businessProfile,
          organizationProfile: current.organizationProfile,
          automations: automationRows.rows.map((row) => ({
            automationId: row.id,
            name: row.name,
            description: row.description,
            status: row.status,
            definition: row.draft_definition,
          })),
        },
      };
    });
  }

  /** Bundle detail with a live plain-words diff and apply history. */
  public async getBundle(context: TenantRequestContext, bundleIdInput: string) {
    const bundleId = uuidSchema.parse(bundleIdInput);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const bundle = await this.loadBundle(transaction, bundleId);
      const compiled = compileConfiguration(bundle.items);
      const current = await this.readCurrentState(
        transaction,
        context,
        compiled.items
          .filter((item) => item.kind === 'automation_draft')
          .map((item) => item.automationId),
      );
      const attempts = await sql<{
        id: string;
        outcome: string;
        steps: ConfigurationStepOutcome[];
        created_at: Date;
      }>`select id, outcome, steps, created_at
        from configuration.apply_attempts
        where bundle_id = ${bundleId}::uuid
        order by created_at desc, id
        limit 50`.execute(transaction);
      const applied = await sql<{ id: string; items: ConfigurationItem[] }>`
        select id, items from configuration.bundles where status = 'APPLIED'`.execute(transaction);
      const rollback =
        bundle.status === 'SUPERSEDED'
          ? buildRollbackPlan({
              targetItems: bundle.items,
              currentlyAppliedItems: applied.rows[0]?.items ?? null,
              current,
            })
          : null;
      return {
        bundle: bundleView(bundle),
        diff: diffConfiguration(compiled, current),
        attempts: attempts.rows.map((attempt) => ({
          attemptId: attempt.id,
          outcome: attempt.outcome,
          steps: attempt.steps,
          createdAt: attempt.created_at.toISOString(),
        })),
        rollbackNotes: rollback?.notes ?? [],
      };
    });
  }

  public async createBlueprint(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { name: string; description?: string; items: unknown },
  ): Promise<
    CommandResult<{ blueprintId: string; version: number; errors: string[]; warnings: string[] }>
  > {
    const name = nameSchema.parse(input.name);
    const description = descriptionSchema.parse(input.description);
    const compiled = compileConfiguration(input.items);
    const blueprintId = randomUUID();
    return this.commands.execute(
      {
        action: 'configuration.blueprint.create',
        permission: 'configuration.manage',
        risk: 'MEDIUM',
        resource: () => ({ type: 'configuration.blueprint', id: blueprintId }),
        resourceIdentity: 'generated',
        event: {
          type: 'configuration.blueprint.created',
          data: (_input, result) => ({ blueprintId, version: result.version }),
        },
        audit: {
          afterState: (_input, result) => ({
            blueprintId,
            name,
            version: result.version,
            valid: compiled.errors.length === 0,
          }),
        },
        execute: async (transaction) => {
          await sql`select pg_advisory_xact_lock(hashtext(${`configuration:blueprint:${context.tenantId}:${name}`}))`.execute(
            transaction,
          );
          const next = await sql<{ next_version: number }>`select
              coalesce(max(version), 0) + 1 as next_version
            from configuration.blueprints where name = ${name}`.execute(transaction);
          const version = next.rows[0]?.next_version ?? 1;
          await sql`insert into configuration.blueprints (
              id, tenant_id, name, description, version, status, items,
              items_digest, validation, created_by_user_id
            ) values (
              ${blueprintId}::uuid, ${context.tenantId}::uuid, ${name},
              ${description ?? null}, ${version},
              ${compiled.errors.length === 0 ? 'APPROVED' : 'DRAFT'},
              ${JSON.stringify(compiled.items)}::jsonb, ${compiled.digest},
              ${JSON.stringify({ errors: compiled.errors, warnings: compiled.warnings })}::jsonb,
              ${context.actorId}::uuid
            )`.execute(transaction);
          return {
            blueprintId,
            version,
            errors: compiled.errors,
            warnings: compiled.warnings,
          };
        },
      },
      {
        context,
        input: { name, digest: compiled.digest },
        idempotencyKey,
      },
    );
  }

  public async createBundle(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { name: string; items?: unknown; blueprintId?: string },
  ): Promise<
    CommandResult<{
      bundleId: string;
      version: number;
      status: string;
      errors: string[];
      warnings: string[];
    }>
  > {
    const name = nameSchema.parse(input.name);
    let items = input.items;
    let sourceBlueprintId: string | null = null;
    let sourceBlueprintVersion: number | null = null;
    if (input.blueprintId) {
      const blueprintId = uuidSchema.parse(input.blueprintId);
      const blueprint = await withTenantTransaction(this.database, context, async (transaction) => {
        const result = await sql<BlueprintRow>`select id, name, description, version, status,
            items, items_digest, validation, created_at, updated_at
          from configuration.blueprints where id = ${blueprintId}::uuid`.execute(transaction);
        return result.rows[0];
      });
      if (!blueprint) throw new ConfigurationInvariantError('Blueprint was not found');
      if (blueprint.status === 'DEPRECATED') {
        throw new ConfigurationInvariantError('That blueprint version is deprecated.');
      }
      items = blueprint.items;
      sourceBlueprintId = blueprint.id;
      sourceBlueprintVersion = blueprint.version;
    }
    const compiled = compileConfiguration(items);
    return this.insertBundle(context, idempotencyKey, {
      name,
      compiled,
      sourceBlueprintId,
      sourceBlueprintVersion,
      parentBundleId: null,
    });
  }

  /**
   * Apply a VALIDATED (or FAILED, retrying) bundle. HIGH risk: without a
   * decided approval the executor persists a digest-bound approval request
   * and throws ApprovalRequiredError (HTTP 202). The approval input binds
   * bundle id + version + plan digest, so a changed plan can never ride an
   * approval granted for another one.
   */
  public async apply(
    context: TenantRequestContext,
    idempotencyKey: string,
    bundleIdInput: string,
    approvalId?: string,
  ): Promise<
    CommandResult<{
      bundleId: string;
      version: number;
      status: string;
      steps: ConfigurationStepOutcome[];
    }>
  > {
    const bundleId = uuidSchema.parse(bundleIdInput);
    const bundle = await withTenantTransaction(this.database, context, (transaction) =>
      this.loadBundle(transaction, bundleId),
    );
    if (bundle.status !== 'VALIDATED' && bundle.status !== 'FAILED') {
      throw new ConfigurationInvariantError(
        bundle.status === 'DRAFT'
          ? 'This setup version has problems to fix first. Save a corrected new version.'
          : `This setup version is ${bundle.status.toLowerCase()} and cannot be applied.`,
      );
    }
    const compiled = compileConfiguration(bundle.items);
    if (compiled.errors.length > 0 || compiled.digest !== bundle.plan_digest) {
      throw new ConfigurationInvariantError(
        'This setup version no longer compiles to the plan that was saved. ' +
          'Save a new version and apply that instead.',
      );
    }
    const missing = [...new Set(compiled.steps.map((step) => step.permission))].filter(
      (permission) => !context.permissions.includes(permission),
    );
    if (missing.length > 0) {
      throw new ConfigurationInvariantError(
        `You cannot apply this setup version because you do not hold: ${missing.join(', ')}.`,
      );
    }
    return this.commands.execute(
      {
        action: 'configuration.bundle.apply',
        permission: 'configuration.apply',
        risk: 'HIGH',
        resource: () => ({ type: 'configuration.bundle', id: bundleId }),
        event: {
          type: 'configuration.bundle.apply_completed',
          data: (_input, result) => ({
            bundleId,
            version: result.version,
            status: result.status,
          }),
        },
        audit: {
          afterState: (_input, result) => ({
            bundleId,
            version: result.version,
            status: result.status,
            planDigest: bundle.plan_digest,
            steps: result.steps.map((step) => ({
              action: step.action,
              outcome: step.outcome,
            })),
          }),
        },
        execute: async (transaction) => {
          const current = await sql<BundleRow>`select id, name, version, status,
              source_blueprint_id, source_blueprint_version, parent_bundle_id,
              compiler_version, items, compiled_plan, plan_digest, validation,
              applied_at, created_at, updated_at
            from configuration.bundles where id = ${bundleId}::uuid for update`.execute(
            transaction,
          );
          const row = current.rows[0];
          if (!row || (row.status !== 'VALIDATED' && row.status !== 'FAILED')) {
            throw new ConfigurationInvariantError('This setup version cannot be applied now.');
          }
          if (row.plan_digest !== bundle.plan_digest) {
            throw new ConfigurationInvariantError(
              'The plan changed after approval was requested. Review it and apply again.',
            );
          }
          // Steps run through the canonical owning commands in their own
          // transactions (the executor's model). This outer transaction only
          // holds the bundle row lock, so there is no lock cycle; a step
          // failure is recorded truthfully instead of rolling back steps
          // that already committed through their own commands.
          const outcomes: ConfigurationStepOutcome[] = [];
          let failed = false;
          for (const step of compiled.steps) {
            if (failed) {
              outcomes.push({
                sequence: step.sequence,
                kind: step.kind,
                action: step.action,
                outcome: 'not_attempted',
              });
              continue;
            }
            try {
              await this.runStep(context, bundleId, bundle.plan_digest, step);
              outcomes.push({
                sequence: step.sequence,
                kind: step.kind,
                action: step.action,
                outcome: 'applied',
              });
            } catch (error) {
              failed = true;
              outcomes.push({
                sequence: step.sequence,
                kind: step.kind,
                action: step.action,
                outcome: 'failed',
                detail: error instanceof Error ? error.message.slice(0, 500) : 'Step failed.',
              });
            }
          }
          const status = failed ? 'FAILED' : 'APPLIED';
          await sql`insert into configuration.apply_attempts (
              tenant_id, bundle_id, outcome, steps, actor_user_id, correlation_id
            ) values (
              ${context.tenantId}::uuid, ${bundleId}::uuid, ${status},
              ${JSON.stringify(outcomes)}::jsonb, ${context.actorId}::uuid,
              ${context.correlationId}
            )`.execute(transaction);
          if (!failed) {
            await sql`update configuration.bundles
              set status = 'SUPERSEDED'
              where status = 'APPLIED' and id <> ${bundleId}::uuid`.execute(transaction);
            await sql`update configuration.bundles
              set status = 'APPLIED', applied_at = now(),
                  applied_by_user_id = ${context.actorId}::uuid
              where id = ${bundleId}::uuid`.execute(transaction);
          } else {
            await sql`update configuration.bundles
              set status = 'FAILED'
              where id = ${bundleId}::uuid`.execute(transaction);
          }
          return { bundleId, version: row.version, status, steps: outcomes };
        },
      },
      {
        context,
        input: { bundleId, version: bundle.version, planDigest: bundle.plan_digest },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Roll back to a previously applied (now SUPERSEDED) bundle: create a new
   * bundle version carrying that bundle's exact items/plan and apply it
   * through the same HIGH approval + canonical commands. The rollback bundle
   * creation key is deterministic per (target, currently applied) pair, so
   * the approval waiting/finish replay finds the same rollback bundle
   * instead of minting a new one the approval does not bind.
   */
  public async rollback(
    context: TenantRequestContext,
    idempotencyKey: string,
    targetBundleIdInput: string,
    approvalId?: string,
  ): Promise<
    CommandResult<{
      bundleId: string;
      version: number;
      status: string;
      steps: ConfigurationStepOutcome[];
    }>
  > {
    const targetBundleId = uuidSchema.parse(targetBundleIdInput);
    const { target, appliedId } = await withTenantTransaction(
      this.database,
      context,
      async (transaction) => {
        const targetRow = await this.loadBundle(transaction, targetBundleId);
        const applied = await sql<{ id: string }>`
          select id from configuration.bundles where status = 'APPLIED'`.execute(transaction);
        return { target: targetRow, appliedId: applied.rows[0]?.id ?? 'none' };
      },
    );
    if (target.status !== 'SUPERSEDED') {
      throw new ConfigurationInvariantError(
        'Only a setup version that was applied before can be rolled back to.',
      );
    }
    const compiled = compileConfiguration(target.items);
    if (compiled.errors.length > 0 || compiled.digest !== target.plan_digest) {
      throw new ConfigurationInvariantError(
        'That setup version no longer compiles to its saved plan, so it cannot be rolled back to.',
      );
    }
    const created = await this.insertBundle(
      context,
      derivedIdempotencyKey(
        `configuration:rollback:${targetBundleId}`,
        `${appliedId}:${target.plan_digest}`,
      ),
      {
        name: `Rollback to version ${String(target.version)}`,
        compiled,
        sourceBlueprintId: null,
        sourceBlueprintVersion: null,
        parentBundleId: targetBundleId,
      },
    );
    return this.apply(context, idempotencyKey, created.result.bundleId, approvalId);
  }

  private async insertBundle(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: {
      name: string;
      compiled: CompiledConfiguration;
      sourceBlueprintId: string | null;
      sourceBlueprintVersion: number | null;
      parentBundleId: string | null;
    },
  ): Promise<
    CommandResult<{
      bundleId: string;
      version: number;
      status: string;
      errors: string[];
      warnings: string[];
    }>
  > {
    const { compiled } = input;
    const bundleId = randomUUID();
    const status = compiled.errors.length === 0 ? 'VALIDATED' : 'DRAFT';
    return this.commands.execute(
      {
        action: 'configuration.bundle.create',
        permission: 'configuration.manage',
        risk: 'MEDIUM',
        resource: () => ({ type: 'configuration.bundle', id: bundleId }),
        resourceIdentity: 'generated',
        event: {
          type: 'configuration.bundle.created',
          data: (_input, result) => ({
            bundleId: result.bundleId,
            version: result.version,
            status: result.status,
          }),
        },
        audit: {
          afterState: (_input, result) => ({
            bundleId: result.bundleId,
            name: input.name,
            version: result.version,
            status: result.status,
            planDigest: compiled.digest,
          }),
        },
        execute: async (transaction) => {
          await sql`select pg_advisory_xact_lock(hashtext(${`configuration:bundle:${context.tenantId}`}))`.execute(
            transaction,
          );
          const next = await sql<{ next_version: number }>`select
              coalesce(max(version), 0) + 1 as next_version
            from configuration.bundles`.execute(transaction);
          const version = next.rows[0]?.next_version ?? 1;
          await sql`insert into configuration.bundles (
              id, tenant_id, name, version, status, source_blueprint_id,
              source_blueprint_version, parent_bundle_id, compiler_version,
              items, compiled_plan, plan_digest, validation, created_by_user_id
            ) values (
              ${bundleId}::uuid, ${context.tenantId}::uuid, ${input.name},
              ${version}, ${status},
              ${input.sourceBlueprintId}::uuid, ${input.sourceBlueprintVersion},
              ${input.parentBundleId}::uuid, ${compiled.compilerVersion},
              ${JSON.stringify(compiled.items)}::jsonb,
              ${JSON.stringify(compiled.steps)}::jsonb, ${compiled.digest},
              ${JSON.stringify({ errors: compiled.errors, warnings: compiled.warnings })}::jsonb,
              ${context.actorId}::uuid
            )`.execute(transaction);
          return {
            bundleId,
            version,
            status,
            errors: compiled.errors,
            warnings: compiled.warnings,
          };
        },
      },
      {
        context,
        input: {
          name: input.name,
          digest: compiled.digest,
          sourceBlueprintId: input.sourceBlueprintId,
          parentBundleId: input.parentBundleId,
        },
        idempotencyKey,
      },
    );
  }

  /** Dispatch one compiled step to its canonical owning command. */
  private async runStep(
    context: TenantRequestContext,
    bundleId: string,
    planDigest: string,
    step: ConfigurationPlanStep,
  ): Promise<void> {
    const stepKey = derivedIdempotencyKey(
      `configuration:bundle:${bundleId}:step:${String(step.sequence)}`,
      planDigest,
    );
    switch (step.kind) {
      case 'organization_profile':
        await this.identity.updateOrganization(context, stepKey, {
          name: step.input['name'] as string,
          locale: step.input['locale'] as string,
          timezone: step.input['timezone'] as string,
          ...(typeof step.input['profileOwnerMembershipId'] === 'string'
            ? { profileOwnerMembershipId: step.input['profileOwnerMembershipId'] }
            : {}),
        });
        return;
      case 'business_profile':
        await this.onboarding.updateProfile(context, stepKey, {
          countryCode: step.input['countryCode'] as string,
          currencyCode: step.input['currencyCode'] as string,
          timezone: step.input['timezone'] as string,
          locale: step.input['locale'] as string,
          industryCode: step.input['industryCode'] as string,
          customerModel: step.input['customerModel'] as 'B2C' | 'B2B' | 'HYBRID',
          commerceModel: step.input['commerceModel'] as
            | 'ECOMMERCE'
            | 'OMNICHANNEL'
            | 'SERVICES'
            | 'MARKETPLACE'
            | 'WHOLESALE'
            | 'HYBRID'
            | 'OTHER',
          monthlyOrderVolumeBand: step.input['monthlyOrderVolumeBand'] as
            | 'NONE'
            | '1_100'
            | '101_1000'
            | '1001_5000'
            | '5001_20000'
            | '20000_PLUS',
          monthlyConversationVolumeBand: step.input['monthlyConversationVolumeBand'] as
            | 'NONE'
            | '1_100'
            | '101_1000'
            | '1001_5000'
            | '5001_20000'
            | '20000_PLUS',
          goals: step.input['goals'] as (
            | 'SUPPORT_AUTOMATION'
            | 'ORDER_OPERATIONS'
            | 'RECOVERY'
            | 'SALES_GROWTH'
            | 'CAMPAIGNS'
            | 'SHIPPING'
            | 'RETURNS'
            | 'ANALYTICS'
            | 'AI_OPERATORS'
          )[],
        });
        return;
      case 'automation_draft':
        await this.automations.updateDraft(context, stepKey, step.input['automationId'] as string, {
          name: step.input['name'] as string,
          ...(typeof step.input['description'] === 'string'
            ? { description: step.input['description'] }
            : {}),
          definition: step.input['definition'],
        });
        return;
    }
  }

  private async loadBundle(
    transaction: Parameters<Parameters<typeof withTenantTransaction>[2]>[0],
    bundleId: string,
  ): Promise<BundleRow> {
    const result = await sql<BundleRow>`select id, name, version, status,
        source_blueprint_id, source_blueprint_version, parent_bundle_id,
        compiler_version, items, compiled_plan, plan_digest, validation,
        applied_at, created_at, updated_at
      from configuration.bundles where id = ${bundleId}::uuid`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new ConfigurationInvariantError('Setup version was not found');
    return row;
  }

  private async readCurrentState(
    transaction: Parameters<Parameters<typeof withTenantTransaction>[2]>[0],
    context: TenantRequestContext,
    automationIds: readonly string[],
  ): Promise<CurrentConfigurationState> {
    const organization = await sql<{
      name: string;
      locale: string;
      timezone: string;
      profile_owner_membership_id: string | null;
    }>`select name, locale, timezone, profile_owner_membership_id
      from identity.organizations where id = ${context.tenantId}::uuid`.execute(transaction);
    const org = organization.rows[0];
    if (!org) throw new ConfigurationInvariantError('Organization was not found');
    const profile = await sql<{
      country_code: string;
      currency_code: string;
      industry_code: string;
      customer_model: string;
      commerce_model: string;
      monthly_order_volume_band: string;
      monthly_conversation_volume_band: string;
      goals: string[];
    }>`select country_code, currency_code, industry_code, customer_model,
          commerce_model, monthly_order_volume_band,
          monthly_conversation_volume_band, goals
      from identity.organization_business_profiles
      where tenant_id = ${context.tenantId}::uuid`.execute(transaction);
    const profileRow = profile.rows[0];
    const automations: CurrentConfigurationState['automations'] = {};
    for (const automationId of automationIds) automations[automationId] = null;
    if (automationIds.length > 0) {
      const rows = await sql<{
        id: string;
        name: string;
        description: string | null;
        status: string;
        draft_definition: CurrentConfigurationState['automations'][string] extends infer T
          ? T extends { definition: infer D }
            ? D
            : never
          : never;
      }>`select id, name, description, status, draft_definition
        from automation.automations
        where id = any(${[...automationIds]}::uuid[]) and status <> 'ARCHIVED'`.execute(
        transaction,
      );
      for (const row of rows.rows) {
        automations[row.id] = {
          name: row.name,
          description: row.description,
          status: row.status,
          definition: row.draft_definition,
        };
      }
    }
    return {
      organizationProfile: {
        name: org.name,
        locale: org.locale,
        timezone: org.timezone,
        profileOwnerMembershipId: org.profile_owner_membership_id,
      },
      businessProfile: profileRow
        ? {
            countryCode: profileRow.country_code,
            currencyCode: profileRow.currency_code,
            timezone: org.timezone,
            locale: org.locale,
            industryCode: profileRow.industry_code,
            customerModel: profileRow.customer_model as 'B2C' | 'B2B' | 'HYBRID',
            commerceModel: profileRow.commerce_model as 'ECOMMERCE',
            monthlyOrderVolumeBand: profileRow.monthly_order_volume_band as 'NONE',
            monthlyConversationVolumeBand: profileRow.monthly_conversation_volume_band as 'NONE',
            goals: profileRow.goals as 'SUPPORT_AUTOMATION'[],
          }
        : null,
      automations,
    };
  }
}
