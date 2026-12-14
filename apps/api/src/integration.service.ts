import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import {
  ConnectorError,
  ConnectorRegistry,
  isDevelopmentConnectorKey,
  isSecretReference,
  providerAssetSchema,
  SecretResolutionError,
  type Connector,
  type ProviderAsset,
} from '@platform/connectors';
import { connectorManifestSchema } from '@platform/contracts';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import { z } from 'zod';

/**
 * Connection settings are bounded, non-secret configuration. Each real
 * adapter additionally validates its own strict settings schema before any
 * provider call; secrets belong behind the secret reference, never here.
 */
const boundedSettingsSchema = z
  .record(z.string().min(1).max(128), z.unknown())
  .refine((settings) => Object.keys(settings).length <= 32, {
    message: 'Connection settings must contain at most 32 keys',
  })
  .refine((settings) => JSON.stringify(settings).length <= 8_192, {
    message: 'Connection settings must serialize to at most 8192 bytes',
  });

const connectInputSchema = z.object({
  connectorKey: z.string().regex(/^[a-z][a-z0-9-]*$/),
  displayName: z.string().trim().min(1).max(200),
  // Typed reference only (secret://… for real adapters,
  // development://… for development fixtures). A raw provider token is
  // rejected here so it can never be persisted (audit P1-4); the
  // connector-specific check runs in assertSecretReferenceShape.
  secretReference: z.string().trim().min(1).max(500),
  keyVersion: z.string().trim().min(1).max(100),
  settings: boundedSettingsSchema.default({}),
});

export type ConnectIntegrationInput = z.input<typeof connectInputSchema>;

const secretRotationInputSchema = z.object({
  secretReference: z.string().trim().min(1).max(500),
  keyVersion: z.string().trim().min(1).max(100),
});

export type SecretRotationInput = z.input<typeof secretRotationInputSchema>;

const syncRunInputSchema = z.object({
  kind: z.enum(['INITIAL', 'INCREMENTAL', 'BACKFILL', 'RECONCILIATION', 'MANUAL']),
  cursor: z.record(z.string(), z.unknown()).default({}),
});

export type CreateIntegrationSyncRunInput = z.input<typeof syncRunInputSchema>;

const webhookSubscriptionInputSchema = z.object({
  callbackUrl: z.url().max(2_000),
});

export type CreateWebhookSubscriptionInput = z.input<typeof webhookSubscriptionInputSchema>;

const providerActionInputSchema = z.object({
  actionType: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  input: z.record(z.string(), z.unknown()).default({}),
});

export type CreateProviderActionInput = z.input<typeof providerActionInputSchema>;

export interface IntegrationConnection {
  id: string;
  connectorKey: string;
  displayName: string;
  status: 'PENDING' | 'CONNECTED' | 'DEGRADED' | 'DISCONNECTED' | 'REVOKED' | 'FAILED';
  capabilities: readonly string[];
  lastValidatedAt: Date | null;
  lastErrorCode: string | null;
  health: {
    status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNKNOWN';
    checkedAt: Date;
    latencyMs: number | null;
  } | null;
}

export interface IntegrationProviderAsset {
  id: string;
  assetType: string;
  providerId: string;
  name: string | null;
  state: string;
  attributes: Record<string, unknown>;
}

export interface IntegrationSyncRun {
  id: string;
  kind: 'INITIAL' | 'INCREMENTAL' | 'BACKFILL' | 'RECONCILIATION' | 'MANUAL';
  state: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  cursor: Record<string, unknown>;
  progress: Record<string, unknown>;
  temporalWorkflowId: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  lastError: string | null;
}

export interface IntegrationWebhookSubscription {
  id: string;
  callbackUrl: string;
  providerSubscriptionId: string | null;
  state: 'PENDING_REGISTER' | 'ACTIVE' | 'PENDING_UNREGISTER' | 'FAILED' | 'REMOVED';
  operation: 'REGISTER' | 'UNREGISTER';
  attempts: number;
  lastError: string | null;
}

export interface IntegrationProviderAction {
  id: string;
  actionType: string;
  state: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'DEAD_LETTER' | 'CANCELED';
  providerActionId: string | null;
  result: Record<string, unknown>;
  attempts: number;
  lastError: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/**
 * Tenant-scoped connection lifecycle. The only credential value accepted here
 * is an opaque typed secret reference; secrets never enter audit or outbox
 * records (only a reference fingerprint does).
 *
 * Ordering (audit P1-3): no provider call happens before authorization,
 * approval and commit. Connect/rotate commit the desired state first
 * (connection PENDING / new reference active), then validate against the
 * provider post-commit and record the outcome in a new tenant transaction.
 * Asset refresh and health checks likewise commit their command first and
 * call the provider afterwards. Local shape validation (settings bounds,
 * reference format) is not a provider call and stays pre-command.
 */
export class IntegrationService {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly connectors: ConnectorRegistry,
  ) {}

  public async list(context: TenantRequestContext): Promise<readonly IntegrationConnection[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        id: string;
        connector_key: string;
        display_name: string;
        status: IntegrationConnection['status'];
        capabilities: unknown;
        last_validated_at: Date | null;
        last_error_code: string | null;
        health_status: IntegrationConnection['health'] extends { status: infer Status }
          ? Status
          : never;
        health_checked_at: Date | null;
        latency_ms: number | null;
      }>`select connection.id, connection.connector_key, connection.display_name, connection.status,
          connection.capabilities, connection.last_validated_at, connection.last_error_code,
          health.status as health_status, health.checked_at as health_checked_at, health.latency_ms
        from integrations.connections as connection
        left join integrations.connection_health as health
          on health.tenant_id = connection.tenant_id and health.connection_id = connection.id
        order by lower(connection.display_name), connection.id`.execute(transaction);
      return result.rows.map((connection) => ({
        id: connection.id,
        connectorKey: connection.connector_key,
        displayName: connection.display_name,
        status: connection.status,
        capabilities: parseCapabilities(connection.capabilities),
        lastValidatedAt: connection.last_validated_at,
        lastErrorCode: connection.last_error_code,
        health:
          connection.health_checked_at === null
            ? null
            : {
                status: connection.health_status,
                checkedAt: connection.health_checked_at,
                latencyMs: connection.latency_ms,
              },
      }));
    });
  }

  public async connect(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: ConnectIntegrationInput,
    approvalId?: string,
  ): Promise<CommandResult<{ connectionId: string; status: 'PENDING' | 'CONNECTED' | 'FAILED' }>> {
    const validated = connectInputSchema.parse(input);
    const connector = this.connectors.get(validated.connectorKey);
    assertSecretReferenceShape(validated.connectorKey, validated.secretReference);
    const connectionId = randomUUID();
    const secretReferenceId = randomUUID();
    const capabilities = [...connector.manifest.capabilities];

    const committed = await this.commands.execute(
      {
        action: 'integrations.connection.connect',
        permission: 'integrations.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'integration.connection', id: connectionId }),
        resourceIdentity: 'generated',
        event: {
          type: 'integration.connection.connected',
          data: (_input, result) => ({
            connectionId: result.connectionId,
            connectorKey: validated.connectorKey,
          }),
          dedupeKey: () => `integration:connection:connected:${connectionId}`,
        },
        audit: {
          afterState: (_input, result) => ({
            connectionId: result.connectionId,
            connectorKey: validated.connectorKey,
            displayName: validated.displayName,
            status: result.status,
          }),
          metadata: () => ({ keyVersion: validated.keyVersion }),
        },
        execute: async (transaction) => {
          const definition = await sql<{
            key: string;
            version: string;
            manifest: unknown;
          }>`select key, version, manifest
            from integrations.connector_definitions
            where key = ${validated.connectorKey} and enabled
            for share`.execute(transaction);
          if (!definition.rows[0])
            throw new Error('Connector is not available in this environment');
          const registeredDefinition = connectorManifestSchema.parse(definition.rows[0].manifest);
          if (
            registeredDefinition.key !== connector.manifest.key ||
            registeredDefinition.version !== connector.manifest.version ||
            definition.rows[0].version !== connector.manifest.version
          )
            throw new Error('Connector definition does not match the registered runtime adapter');
          await sql`insert into integrations.secret_references (
            id, tenant_id, provider, reference, key_version, metadata
          ) values (
            ${secretReferenceId}::uuid, ${context.tenantId}::uuid, ${validated.connectorKey},
            ${validated.secretReference}, ${validated.keyVersion}, '{"referenceOnly":true}'::jsonb
          )`.execute(transaction);
          await sql`insert into integrations.connections (
            id, tenant_id, connector_key, secret_reference_id, display_name, status,
            settings, capabilities
          ) values (
            ${connectionId}::uuid, ${context.tenantId}::uuid, ${validated.connectorKey},
            ${secretReferenceId}::uuid, ${validated.displayName}, 'PENDING',
            ${JSON.stringify(validated.settings)}::jsonb, ${JSON.stringify(capabilities)}::jsonb
          )`.execute(transaction);
          return { connectionId, status: 'PENDING' as const };
        },
      },
      {
        context,
        input: {
          connectorKey: validated.connectorKey,
          displayName: validated.displayName,
          keyVersion: validated.keyVersion,
          secretReferenceFingerprint: secretReferenceFingerprint(validated.secretReference),
          settings: validated.settings,
        },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    if (committed.replayed) {
      // No second provider call on replay; report the recorded state.
      const storedConnectionId = (committed.result as { connectionId?: unknown }).connectionId;
      const replayedConnectionId =
        typeof storedConnectionId === 'string' ? storedConnectionId : connectionId;
      const recorded = await this.recordedConnectionStatus(context, replayedConnectionId);
      return {
        ...committed,
        result: { connectionId: replayedConnectionId, status: recorded },
      } as CommandResult<{
        connectionId: string;
        status: 'PENDING' | 'CONNECTED' | 'FAILED';
      }>;
    }
    // Post-commit provider validation: authorization, approval and the
    // desired-state transaction have all completed before this call.
    const status = await this.validateAndRecordConnectionState(context, {
      connectionId,
      connector,
      settings: validated.settings,
      secretReference: validated.secretReference,
    });
    return { ...committed, result: { connectionId, status } };
  }

  public async disconnect(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    approvalId?: string,
  ): Promise<CommandResult<{ connectionId: string; status: 'DISCONNECTED' }>> {
    const id = z.guid().parse(connectionId);
    return this.commands.execute(
      {
        action: 'integrations.connection.disconnect',
        permission: 'integrations.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integration.connection.disconnected',
          data: (_input, result) => result,
          dedupeKey: () => `integration:connection:disconnected:${id}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const updated = await sql<{ id: string }>`update integrations.connections
            set status = 'DISCONNECTED', updated_at = now()
            where id = ${id}::uuid and status <> 'REVOKED'
            returning id`.execute(transaction);
          if (!updated.rows[0]) throw new Error('Connection was not found or has been revoked');
          return { connectionId: id, status: 'DISCONNECTED' as const };
        },
      },
      {
        context,
        input: { connectionId: id },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async listAssets(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<readonly IntegrationProviderAsset[]> {
    const id = z.guid().parse(connectionId);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        id: string;
        asset_type: string;
        provider_id: string;
        name: string | null;
        state: string;
        attributes: Record<string, unknown>;
      }>`select id, asset_type, provider_id, name, state, attributes
        from integrations.provider_assets where connection_id = ${id}::uuid
        order by asset_type, provider_id`.execute(transaction);
      return result.rows.map((asset) => ({
        id: asset.id,
        assetType: asset.asset_type,
        providerId: asset.provider_id,
        name: asset.name,
        state: asset.state,
        attributes: asset.attributes,
      }));
    });
  }

  public async listSyncRuns(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<readonly IntegrationSyncRun[]> {
    const id = z.guid().parse(connectionId);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        id: string;
        kind: IntegrationSyncRun['kind'];
        state: IntegrationSyncRun['state'];
        cursor: Record<string, unknown>;
        progress: Record<string, unknown>;
        temporal_workflow_id: string | null;
        started_at: Date | null;
        finished_at: Date | null;
        last_error: string | null;
      }>`select id, kind, state, cursor, progress, temporal_workflow_id, started_at, finished_at, last_error
        from integrations.sync_runs where connection_id = ${id}::uuid
        order by created_at desc, id desc limit 100`.execute(transaction);
      return result.rows.map((run) => ({
        id: run.id,
        kind: run.kind,
        state: run.state,
        cursor: run.cursor,
        progress: run.progress,
        temporalWorkflowId: run.temporal_workflow_id,
        startedAt: run.started_at,
        finishedAt: run.finished_at,
        lastError: run.last_error,
      }));
    });
  }

  public async listWebhookSubscriptions(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<readonly IntegrationWebhookSubscription[]> {
    const id = z.guid().parse(connectionId);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        id: string;
        callback_url: string;
        provider_subscription_id: string | null;
        state: IntegrationWebhookSubscription['state'];
        operation: IntegrationWebhookSubscription['operation'];
        attempts: number;
        last_error: string | null;
      }>`select id, callback_url, provider_subscription_id, state, operation, attempts, last_error
        from integrations.webhook_subscriptions where connection_id = ${id}::uuid
        order by created_at desc, id desc limit 100`.execute(transaction);
      return result.rows.map((subscription) => ({
        id: subscription.id,
        callbackUrl: subscription.callback_url,
        providerSubscriptionId: subscription.provider_subscription_id,
        state: subscription.state,
        operation: subscription.operation,
        attempts: subscription.attempts,
        lastError: subscription.last_error,
      }));
    });
  }

  public async listProviderActions(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<readonly IntegrationProviderAction[]> {
    const id = z.guid().parse(connectionId);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        id: string;
        action_type: string;
        state: IntegrationProviderAction['state'];
        provider_action_id: string | null;
        result: Record<string, unknown>;
        attempts: number;
        last_error: string | null;
        started_at: Date | null;
        finished_at: Date | null;
      }>`select id, action_type, state, provider_action_id, result, attempts, last_error,
          started_at, finished_at
        from integrations.provider_actions
        where connection_id = ${id}::uuid
        order by created_at desc, id desc
        limit 100`.execute(transaction);
      return result.rows.map((action) => ({
        id: action.id,
        actionType: action.action_type,
        state: action.state,
        providerActionId: action.provider_action_id,
        result: action.result,
        attempts: action.attempts,
        lastError: action.last_error,
        startedAt: action.started_at,
        finishedAt: action.finished_at,
      }));
    });
  }

  /**
   * Persists a typed, allowlisted connector action. The provider is invoked by
   * the worker only after this command's transaction, audit, and outbox event
   * commit successfully.
   */
  public async requestProviderAction(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    input: CreateProviderActionInput,
    approvalId?: string,
  ): Promise<CommandResult<{ providerActionId: string; state: 'QUEUED' }>> {
    const id = z.guid().parse(connectionId);
    const validated = providerActionInputSchema.parse(input);
    const providerActionId = randomUUID();
    return this.commands.execute(
      {
        action: 'integrations.provider_action.request',
        permission: 'integrations.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integrations.provider_action.requested',
          data: (_input, result) => ({
            ...result,
            connectionId: id,
            actionType: validated.actionType,
          }),
          dedupeKey: () => `integration:provider-action:requested:${providerActionId}`,
        },
        audit: {
          afterState: (_input, result) => ({
            ...result,
            connectionId: id,
            actionType: validated.actionType,
          }),
        },
        execute: async (transaction) => {
          const connection = await sql<{ connector_key: string }>`select connector_key
            from integrations.connections
            where id = ${id}::uuid and status in ('CONNECTED', 'DEGRADED')
            for share`.execute(transaction);
          if (!connection.rows[0])
            throw new Error('A connected integration is required to request a provider action');
          const connector = this.connectors.get(connection.rows[0].connector_key);
          if (!supportsProviderAction(connector, validated.actionType))
            throw new Error('Connector does not support this typed provider action');
          await sql`insert into integrations.provider_actions (
            id, tenant_id, connection_id, action_type, input, idempotency_key
          ) values (
            ${providerActionId}::uuid, ${context.tenantId}::uuid, ${id}::uuid,
            ${validated.actionType}, ${JSON.stringify(validated.input)}::jsonb, ${idempotencyKey.trim()}
          )`.execute(transaction);
          return { providerActionId, state: 'QUEUED' as const };
        },
      },
      {
        context,
        input: { connectionId: id, actionType: validated.actionType, input: validated.input },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async requestWebhookSubscription(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    input: CreateWebhookSubscriptionInput,
    approvalId?: string,
  ): Promise<CommandResult<{ subscriptionId: string; state: 'PENDING_REGISTER' }>> {
    const id = z.guid().parse(connectionId);
    const validated = webhookSubscriptionInputSchema.parse(input);
    assertPublicHttpsCallback(validated.callbackUrl);
    const subscriptionId = randomUUID();
    return this.commands.execute(
      {
        action: 'integrations.webhook.subscribe',
        permission: 'integrations.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integrations.webhook.subscription_requested',
          data: (_input, result) => ({ ...result, connectionId: id }),
          dedupeKey: () => `integration:webhook:subscription-requested:${subscriptionId}`,
        },
        audit: { afterState: (_input, result) => ({ ...result, connectionId: id }) },
        execute: async (transaction) => {
          const connection = await sql<{ connector_key: string }>`select connector_key
            from integrations.connections
            where id = ${id}::uuid and status in ('CONNECTED', 'DEGRADED')
            for share`.execute(transaction);
          if (!connection.rows[0]) throw new Error('A connected integration is required');
          const connector = this.connectors.get(connection.rows[0].connector_key);
          if (!supportsWebhookSubscription(connector))
            throw new Error('Connector does not support webhook subscriptions');
          const inserted = await sql<{
            id: string;
          }>`insert into integrations.webhook_subscriptions (
            id, tenant_id, connection_id, callback_url, operation, state
          ) values (
            ${subscriptionId}::uuid, ${context.tenantId}::uuid, ${id}::uuid,
            ${validated.callbackUrl}, 'REGISTER', 'PENDING_REGISTER'
          ) on conflict (tenant_id, connection_id, callback_url) do update
            set provider_subscription_id = null, operation = 'REGISTER', state = 'PENDING_REGISTER',
                attempts = 0, claimed_by = null, claimed_at = null, next_attempt_at = now(),
                last_error = null, removed_at = null, updated_at = now()
          where integrations.webhook_subscriptions.state = 'REMOVED'
          returning id`.execute(transaction);
          if (!inserted.rows[0]) throw new Error('Webhook callback is already registered');
          return { subscriptionId: inserted.rows[0].id, state: 'PENDING_REGISTER' as const };
        },
      },
      {
        context,
        input: { connectionId: id, callbackUrl: validated.callbackUrl },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async requestWebhookUnsubscription(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    subscriptionId: string,
    approvalId?: string,
  ): Promise<CommandResult<{ subscriptionId: string; state: 'PENDING_UNREGISTER' }>> {
    const id = z.guid().parse(connectionId);
    const subscription = z.guid().parse(subscriptionId);
    return this.commands.execute(
      {
        action: 'integrations.webhook.unsubscribe',
        permission: 'integrations.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'integration.webhook_subscription', id: subscription }),
        event: {
          type: 'integrations.webhook.unsubscription_requested',
          data: (_input, result) => ({ ...result, connectionId: id }),
          dedupeKey: () => `integration:webhook:unsubscription-requested:${subscription}`,
        },
        audit: { afterState: (_input, result) => ({ ...result, connectionId: id }) },
        execute: async (transaction) => {
          const updated = await sql<{ id: string }>`update integrations.webhook_subscriptions
            set operation = 'UNREGISTER', state = 'PENDING_UNREGISTER', attempts = 0,
                claimed_by = null, claimed_at = null, next_attempt_at = now(), last_error = null,
                updated_at = now()
            where id = ${subscription}::uuid and connection_id = ${id}::uuid and state = 'ACTIVE'
            returning id`.execute(transaction);
          if (!updated.rows[0]) throw new Error('Active webhook subscription was not found');
          return { subscriptionId: subscription, state: 'PENDING_UNREGISTER' as const };
        },
      },
      {
        context,
        input: { connectionId: id, subscriptionId: subscription },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async requestSyncRun(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    input: CreateIntegrationSyncRunInput,
    approvalId?: string,
  ): Promise<CommandResult<{ syncRunId: string; state: 'QUEUED' }>> {
    const id = z.guid().parse(connectionId);
    const validated = syncRunInputSchema.parse(input);
    const syncRunId = randomUUID();
    return this.commands.execute(
      {
        action: 'integrations.sync.request',
        permission: 'integrations.sync.execute',
        risk: 'MEDIUM',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integration.sync.requested',
          data: (_input, result) => ({ ...result, connectionId: id, kind: validated.kind }),
          dedupeKey: () => `integration:sync:requested:${syncRunId}`,
        },
        audit: {
          afterState: (_input, result) => ({ ...result, connectionId: id, kind: validated.kind }),
        },
        execute: async (transaction) => {
          const connection = await sql<{ connector_key: string }>`select connector_key
            from integrations.connections
            where id = ${id}::uuid and status in ('CONNECTED', 'DEGRADED')
            for share`.execute(transaction);
          if (!connection.rows[0])
            throw new Error('A connected integration is required to request sync');
          if (!supportsSync(this.connectors.get(connection.rows[0].connector_key)))
            throw new Error('Connector does not support synchronization');
          await sql`insert into integrations.sync_runs (
            id, tenant_id, connection_id, kind, cursor, progress, idempotency_key, temporal_workflow_id
          ) values (
            ${syncRunId}::uuid, ${context.tenantId}::uuid, ${id}::uuid, ${validated.kind},
            ${JSON.stringify(validated.cursor)}::jsonb, '{"pages":0,"items":0}'::jsonb,
            ${idempotencyKey.trim()}, ${`integration-sync:${syncRunId}`}
          )`.execute(transaction);
          return { syncRunId, state: 'QUEUED' as const };
        },
      },
      {
        context,
        input: { connectionId: id, kind: validated.kind, cursor: validated.cursor },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async refreshAssets(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    approvalId?: string,
  ): Promise<CommandResult<{ connectionId: string; assetCount: number }>> {
    const id = z.guid().parse(connectionId);
    // Local capability check only; the provider call happens post-commit.
    const target = await this.resolveConnectionTarget(context, id);
    const connector = this.connectors.get(target.connectorKey);
    if (!supportsAssetDiscovery(connector))
      throw new Error('Connector does not support provider asset discovery');
    const committed = await this.commands.execute(
      {
        action: 'integrations.connection.assets.refresh',
        permission: 'integrations.manage',
        risk: 'MEDIUM',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integration.connection.assets_refreshed',
          data: (_input, result) => result,
          dedupeKey: () => `integration:connection:assets:${id}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const connection = await sql<{ id: string }>`select id
            from integrations.connections where id = ${id}::uuid for share`.execute(transaction);
          if (!connection.rows[0]) throw new Error('Connection was not found');
          return { connectionId: id, assetCount: 0 };
        },
      },
      {
        context,
        input: { connectionId: id },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    if (committed.replayed) {
      const assetCount = await withTenantTransaction(
        this.database,
        context,
        async (transaction) => {
          const counted = await sql<{ count: number }>`select count(*)::integer as count
            from integrations.provider_assets where connection_id = ${id}::uuid`.execute(
            transaction,
          );
          return counted.rows[0]?.count ?? 0;
        },
      );
      return { ...committed, result: { connectionId: id, assetCount } } as CommandResult<{
        connectionId: string;
        assetCount: number;
      }>;
    }
    const assets = providerAssetSchema
      .array()
      .max(1_000)
      .parse(
        await connector.discoverAssets({
          connectionId: id,
          settings: target.settings,
          secretReference: target.secretReference,
        }),
      );
    await withTenantTransaction(this.database, context, async (transaction) => {
      for (const asset of assets) await this.upsertAsset(transaction, context.tenantId, id, asset);
    });
    return { ...committed, result: { connectionId: id, assetCount: assets.length } };
  }

  public async rotateSecret(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
    input: SecretRotationInput,
    approvalId?: string,
  ): Promise<
    CommandResult<{
      connectionId: string;
      keyVersion: string;
      status: 'PENDING' | 'CONNECTED' | 'FAILED';
    }>
  > {
    const id = z.guid().parse(connectionId);
    const validated = secretRotationInputSchema.parse(input);
    const target = await withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        connector_key: string;
        settings: Record<string, unknown>;
        secret_reference_id: string;
      }>`select connector_key, settings, secret_reference_id
        from integrations.connections where id = ${id}::uuid for share`.execute(transaction);
      return result.rows[0];
    });
    if (!target?.secret_reference_id)
      throw new Error('Connection was not found or has no secret reference');
    const connector = this.connectors.get(target.connector_key);
    assertSecretReferenceShape(target.connector_key, validated.secretReference);
    const newReferenceId = randomUUID();
    const committed = await this.commands.execute(
      {
        action: 'integrations.connection.secret.rotate',
        permission: 'integrations.secrets.rotate',
        risk: 'CRITICAL',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integration.connection.secret_rotated',
          data: (_input, result) => result,
          dedupeKey: () => `integration:connection:secret-rotated:${id}:${newReferenceId}`,
        },
        audit: {
          afterState: (_input, result) => result,
          metadata: () => ({ connectorKey: target.connector_key }),
        },
        execute: async (transaction) => {
          await sql`insert into integrations.secret_references (
            id, tenant_id, provider, reference, key_version, state, metadata, rotated_at
          ) values (
            ${newReferenceId}::uuid, ${context.tenantId}::uuid, ${target.connector_key},
            ${validated.secretReference}, ${validated.keyVersion}, 'ACTIVE',
            '{"referenceOnly":true}'::jsonb, now()
          )`.execute(transaction);
          const updated = await sql<{
            id: string;
            secret_reference_id: string;
          }>`update integrations.connections
            set secret_reference_id = ${newReferenceId}::uuid, status = 'PENDING',
                last_error_code = null, last_error_detail = null, updated_at = now()
            where id = ${id}::uuid and secret_reference_id = ${target.secret_reference_id}::uuid
            returning id, secret_reference_id`.execute(transaction);
          if (!updated.rows[0]) throw new Error('Connection changed during secret rotation');
          const remaining = await sql<{ count: number }>`select count(*)::integer as count
            from integrations.connections where secret_reference_id = ${target.secret_reference_id}::uuid`.execute(
            transaction,
          );
          await sql`update integrations.secret_references
            set state = case when ${remaining.rows[0]?.count ?? 0} = 0 then 'REVOKED' else 'ACTIVE' end,
                revoked_at = case when ${remaining.rows[0]?.count ?? 0} = 0 then now() else null end,
                rotated_at = now()
            where id = ${target.secret_reference_id}::uuid`.execute(transaction);
          return { connectionId: id, keyVersion: validated.keyVersion, status: 'PENDING' as const };
        },
      },
      {
        context,
        input: {
          connectionId: id,
          keyVersion: validated.keyVersion,
          secretReferenceFingerprint: secretReferenceFingerprint(validated.secretReference),
        },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    if (committed.replayed) {
      const recorded = await this.recordedConnectionStatus(context, id);
      return {
        ...committed,
        result: { connectionId: id, keyVersion: validated.keyVersion, status: recorded },
      } as CommandResult<{
        connectionId: string;
        keyVersion: string;
        status: 'PENDING' | 'CONNECTED' | 'FAILED';
      }>;
    }
    // Post-commit validation of the rotated reference; a bad rotation marks
    // the connection FAILED instead of silently staying CONNECTED.
    const status = await this.validateAndRecordConnectionState(context, {
      connectionId: id,
      connector,
      settings: target.settings,
      secretReference: validated.secretReference,
    });
    return {
      ...committed,
      result: { connectionId: id, keyVersion: validated.keyVersion, status },
    };
  }

  public async checkHealth(
    context: TenantRequestContext,
    idempotencyKey: string,
    connectionId: string,
  ): Promise<
    CommandResult<{
      connectionId: string;
      status: 'HEALTHY' | 'UNHEALTHY';
      latencyMs: number | null;
    }>
  > {
    const id = z.guid().parse(connectionId);
    const target = await this.resolveConnectionTarget(context, id);
    const connector = this.connectors.get(target.connectorKey);
    const committed = await this.commands.execute(
      {
        action: 'integrations.connection.health_check',
        permission: 'integrations.read',
        risk: 'LOW',
        resource: () => ({ type: 'integration.connection', id }),
        event: {
          type: 'integration.connection.health_recorded',
          data: (_input, result) => result,
          dedupeKey: () => `integration:connection:health:${id}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const connection = await sql<{ id: string }>`select id
            from integrations.connections where id = ${id}::uuid for share`.execute(transaction);
          if (!connection.rows[0]) throw new Error('Connection was not found');
          return { connectionId: id, status: 'UNHEALTHY' as const, latencyMs: null };
        },
      },
      { context, input: { connectionId: id }, idempotencyKey },
    );
    if (committed.replayed) {
      const recorded = await withTenantTransaction(this.database, context, async (transaction) => {
        const health = await sql<{ status: string; latency_ms: number | null }>`select status,
            latency_ms from integrations.connection_health
          where connection_id = ${id}::uuid`.execute(transaction);
        return health.rows[0];
      });
      return {
        ...committed,
        result: {
          connectionId: id,
          status: recorded?.status === 'HEALTHY' ? ('HEALTHY' as const) : ('UNHEALTHY' as const),
          latencyMs: recorded?.latency_ms ?? null,
        },
      } as CommandResult<{
        connectionId: string;
        status: 'HEALTHY' | 'UNHEALTHY';
        latencyMs: number | null;
      }>;
    }
    // Provider probe only after authorization + commit (audit P1-3).
    let status: 'HEALTHY' | 'UNHEALTHY' = 'HEALTHY';
    let latencyMs: number | null = null;
    try {
      latencyMs = (
        await connector.health({
          settings: target.settings,
          secretReference: target.secretReference,
        })
      ).latencyMs;
    } catch {
      status = 'UNHEALTHY';
    }
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`insert into integrations.connection_health (
        tenant_id, connection_id, status, checked_at, latency_ms, detail
      ) values (
        ${context.tenantId}::uuid, ${id}::uuid, ${status}, now(), ${latencyMs},
        ${JSON.stringify(status === 'HEALTHY' ? {} : { code: 'CONNECTOR_HEALTH_CHECK_FAILED' })}::jsonb
      ) on conflict (tenant_id, connection_id) do update
        set status = excluded.status, checked_at = excluded.checked_at,
            latency_ms = excluded.latency_ms, detail = excluded.detail`.execute(transaction);
      await sql`update integrations.connections
        set status = case
              when status in ('CONNECTED', 'DEGRADED') and ${status} = 'HEALTHY' then 'CONNECTED'
              when status in ('CONNECTED', 'DEGRADED') and ${status} = 'UNHEALTHY' then 'DEGRADED'
              else status end,
            last_error_code = case when ${status} = 'UNHEALTHY'
              then 'CONNECTOR_HEALTH_CHECK_FAILED' else null end,
            last_error_detail = null,
            updated_at = now()
        where id = ${id}::uuid`.execute(transaction);
    });
    return { ...committed, result: { connectionId: id, status, latencyMs } };
  }

  private async recordedConnectionStatus(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<'PENDING' | 'CONNECTED' | 'FAILED'> {
    const status = await withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{ status: string }>`select status
        from integrations.connections where id = ${connectionId}::uuid`.execute(transaction);
      return result.rows[0]?.status;
    });
    return status === 'CONNECTED' || status === 'DEGRADED'
      ? 'CONNECTED'
      : status === 'FAILED'
        ? 'FAILED'
        : 'PENDING';
  }

  /** Tenant-scoped connection routing for post-commit provider calls. */
  private async resolveConnectionTarget(
    context: TenantRequestContext,
    connectionId: string,
  ): Promise<{
    connectorKey: string;
    settings: Record<string, unknown>;
    secretReference: string;
  }> {
    const target = await withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        connector_key: string;
        settings: Record<string, unknown>;
        reference: string | null;
      }>`select connection.connector_key, connection.settings, secret.reference
        from integrations.connections as connection
        left join integrations.secret_references as secret
          on secret.tenant_id = connection.tenant_id and secret.id = connection.secret_reference_id
        where connection.id = ${connectionId}::uuid
        for share of connection`.execute(transaction);
      return result.rows[0];
    });
    if (!target?.reference) throw new Error('Connection was not found or has no secret reference');
    return {
      connectorKey: target.connector_key,
      settings: target.settings,
      secretReference: target.reference,
    };
  }

  /**
   * Post-commit provider validation for connect/rotate. Records CONNECTED or
   * FAILED with a bounded error code in a new tenant transaction; the raw
   * provider error and any secret material never persist.
   */
  private async validateAndRecordConnectionState(
    context: TenantRequestContext,
    input: {
      connectionId: string;
      connector: Connector;
      settings: Record<string, unknown>;
      secretReference: string;
    },
  ): Promise<'CONNECTED' | 'FAILED'> {
    let status: 'CONNECTED' | 'FAILED' = 'CONNECTED';
    let errorCode: string | null = null;
    try {
      await input.connector.validateConnection({
        settings: input.settings,
        secretReference: input.secretReference,
      });
    } catch (error) {
      status = 'FAILED';
      errorCode = validationErrorCode(error);
    }
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`update integrations.connections
        set status = ${status},
            last_validated_at = case when ${status} = 'CONNECTED' then now()
              else last_validated_at end,
            last_error_code = ${errorCode},
            last_error_detail = null,
            updated_at = now()
        where id = ${input.connectionId}::uuid and status = 'PENDING'`.execute(transaction);
      await sql`insert into platform.outbox_events (
        tenant_id, event_type, source, correlation_id, causation_id, actor_type,
        resource_type, resource_id, data, dedupe_key
      ) values (
        ${context.tenantId}::uuid,
        ${
          status === 'CONNECTED'
            ? 'integration.connection.validated'
            : 'integration.connection.validation_failed'
        },
        'integrations', ${context.correlationId}, ${input.connectionId}, 'INTEGRATION',
        'integration.connection', ${input.connectionId},
        ${JSON.stringify({ connectionId: input.connectionId, status, errorCode })}::jsonb,
        ${`integration:connection:validation:${input.connectionId}:${status}:${secretReferenceFingerprint(input.secretReference)}`}
      ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
        transaction,
      );
    });
    return status;
  }

  private async upsertAsset(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    asset: ProviderAsset,
  ): Promise<void> {
    await sql`insert into integrations.provider_assets (
      tenant_id, connection_id, asset_type, provider_id, name, state, attributes
    ) values (
      ${tenantId}::uuid, ${connectionId}::uuid, ${asset.assetType}, ${asset.providerId},
      ${asset.name ?? null}, ${asset.state}, ${JSON.stringify(asset.attributes)}::jsonb
    ) on conflict (tenant_id, connection_id, asset_type, provider_id) do update
      set name = excluded.name, state = excluded.state, attributes = excluded.attributes,
          updated_at = now()`.execute(transaction);
  }
}

function parseCapabilities(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((capability): capability is string => typeof capability === 'string');
}

function secretReferenceFingerprint(reference: string): string {
  return createHash('sha256').update(reference).digest('hex');
}

function supportsAssetDiscovery(
  connector: Connector,
): connector is Connector & Required<Pick<Connector, 'discoverAssets'>> {
  return typeof connector.discoverAssets === 'function';
}

function supportsWebhookSubscription(
  connector: Connector,
): connector is Connector & Required<Pick<Connector, 'registerWebhook' | 'unregisterWebhook'>> {
  return (
    typeof connector.registerWebhook === 'function' &&
    typeof connector.unregisterWebhook === 'function'
  );
}

function supportsSync(
  connector: Connector,
): connector is Connector & Required<Pick<Connector, 'sync'>> {
  return typeof connector.sync === 'function';
}

function supportsProviderAction(
  connector: Connector,
  actionType: string,
): connector is Connector & Required<Pick<Connector, 'executeAction' | 'supportedActionTypes'>> {
  return (
    typeof connector.executeAction === 'function' &&
    Array.isArray(connector.supportedActionTypes) &&
    connector.supportedActionTypes.includes(actionType)
  );
}

const blockedCallbackSuffixes = ['.local', '.internal', '.intranet', '.home', '.corp', '.lan'];

/**
 * Static SSRF screen for provider webhook callback URLs. The provider (not
 * this platform) calls the URL, but registering an intranet/metadata target
 * would turn the provider into an SSRF oracle against the tenant's or the
 * platform's network. DNS rebinding to private addresses can only be
 * closed by the calling side; see docs/SECURITY.md residual risks.
 */
export function assertPublicHttpsCallback(callbackUrl: string): void {
  const url = new URL(callbackUrl);
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, '');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    !hostname.includes('.') ||
    blockedCallbackSuffixes.some((suffix) => hostname.endsWith(suffix)) ||
    isIP(hostname) !== 0 ||
    hostname.includes(':')
  )
    throw new Error('Webhook callback must be a public HTTPS hostname');
}

/**
 * Real adapters accept only typed secret:// references; development fixtures
 * accept only their development:// references. Anything else — in
 * particular a raw provider token pasted by mistake — is rejected before it
 * can be persisted (audit P1-4).
 */
function assertSecretReferenceShape(connectorKey: string, secretReference: string): void {
  if (isDevelopmentConnectorKey(connectorKey)) {
    if (!secretReference.startsWith('development://')) {
      throw new Error('Development fixture connections require a development:// reference');
    }
    return;
  }
  if (!isSecretReference(secretReference)) {
    throw new Error(
      'secretReference must be a typed secret:// reference; raw secret values are never accepted',
    );
  }
}

function validationErrorCode(error: unknown): string {
  if (error instanceof ConnectorError) return error.code;
  if (error instanceof SecretResolutionError) return `SECRET_${error.code}`;
  return 'CONNECTION_VALIDATION_FAILED';
}
