import { randomUUID } from 'node:crypto';
import type { SecretResolver } from '@platform/connectors';
import { createEnvSecretResolver } from '@platform/connectors';
import type {
  CommandExecutor,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import {
  API_KEY_RATE_LIMIT_PER_MINUTE,
  DEVELOPER_ENDPOINT_CATALOG,
  DeveloperError,
  NON_GRANTABLE_SCOPES,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNING_MASTER_REFERENCE,
  apiKeyState,
  buildDeveloperOpenApi,
  deriveWebhookSecret,
  generateApiKey,
  generateWebhookSalt,
  parseApiKey,
  validateApiKeyExpiry,
  validateApiKeyScopes,
  validateDeveloperName,
  validateWebhookEventTypes,
  validateWebhookUrl,
  verifyApiKeySecret,
  webhookSecretFingerprint,
  type ApiKeyState,
} from '@platform/developer';

/**
 * Developer Platform (workstream 15, first increment).
 *
 * API keys and outbound webhook subscriptions are tenant rows (migration
 * 0060, FORCE RLS). Every write is a canonical command through
 * CommandExecutor (RBAC/OPA/idempotency/audit/outbox): key create/revoke
 * and webhook create/secret-rotate are HIGH and park for second-person
 * approval; disable/enable/test-send are MEDIUM.
 *
 * Secrets are shown exactly once, on the executed completion only. The
 * command result that CommandExecutor stores for idempotency, audit and
 * outbox never contains the secret: key material is generated inside
 * `execute`, captured in a closure, and attached to the HTTP response
 * after the command commits. An idempotent replay therefore cannot
 * re-show a secret — it says so plainly instead.
 *
 * A presented API key authenticates as a scoped SERVICE identity for its
 * tenant (see authenticateApiKey). It then flows through exactly the
 * same permission checks, OPA, approval, idempotency and audit path as a
 * human; scopes exclude key/webhook management and approval decisions,
 * so a key can neither escalate itself nor approve its own HIGH work.
 */

const KEYS_READ = 'developer.api_keys.read';
const KEYS_MANAGE = 'developer.api_keys.manage';
const WEBHOOKS_READ = 'developer.webhooks.read';
const WEBHOOKS_MANAGE = 'developer.webhooks.manage';

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  state: ApiKeyState;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface WebhookSubscriptionRecord {
  id: string;
  name: string;
  url: string;
  eventTypes: string[];
  status: 'active' | 'disabled';
  secretFingerprint: string;
  consecutiveFailures: number;
  disabledReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  subscriptionId: string;
  eventId: string | null;
  eventType: string;
  status: 'pending' | 'delivered' | 'dead';
  attempts: number;
  nextAttemptAt: string;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export interface ResolvedApiKeyRow {
  tenantId: string;
  keyId: string;
  salt: string;
  hash: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

interface StoredApiKey extends Omit<ApiKeyRecord, 'state'> {
  salt: string;
  hash: string;
}

interface StoredSubscription extends WebhookSubscriptionRecord {
  secretSalt: string;
}

/** Storage port so unit tests can fake persistence without a database. */
export interface DeveloperStore {
  permissionCatalog(
    context: TenantRequestContext,
  ): Promise<{ code: string; category: string; description: string }[]>;
  listKeys(context: TenantRequestContext): Promise<StoredApiKey[]>;
  keyIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    keyId: string,
  ): Promise<StoredApiKey | null>;
  insertKey(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    key: StoredApiKey,
  ): Promise<void>;
  revokeKey(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    keyId: string,
    revokedAt: string,
  ): Promise<void>;
  listSubscriptions(context: TenantRequestContext): Promise<StoredSubscription[]>;
  subscriptionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null>;
  subscriptionById(
    context: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null>;
  insertSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscription: StoredSubscription,
  ): Promise<void>;
  updateSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscriptionId: string,
    patch: Partial<
      Pick<
        StoredSubscription,
        'status' | 'secretSalt' | 'secretFingerprint' | 'consecutiveFailures' | 'disabledReason'
      >
    >,
  ): Promise<void>;
  insertDelivery(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    delivery: { id: string; subscriptionId: string; eventType: string; payload: unknown },
  ): Promise<void>;
  listDeliveries(
    context: TenantRequestContext,
    subscriptionId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: WebhookDeliveryRecord[]; total: number }>;
  resolveKeyByPrefix(prefix: string): Promise<ResolvedApiKeyRow | null>;
  touchKey(tenantId: string, keyId: string, requestId: string): Promise<void>;
}

export interface ApiKeyAuthContext extends TenantRequestContext {
  authKind: 'api_key';
  apiKeyId: string;
  apiKeyPrefix: string;
}

function publicKey(key: StoredApiKey, now: Date): ApiKeyRecord {
  const { salt, hash, ...rest } = key;
  void salt;
  void hash;
  return { ...rest, state: apiKeyState(key, now) };
}

function publicSubscription(subscription: StoredSubscription): WebhookSubscriptionRecord {
  const { secretSalt, ...rest } = subscription;
  void secretSalt;
  return rest;
}

export class DeveloperService {
  private readonly store: DeveloperStore;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly secrets: SecretResolver = createEnvSecretResolver(),
    store?: DeveloperStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.store = store ?? new SqlDeveloperStore(database);
  }

  /* ------------------------------ reads ------------------------------ */

  public async catalog(context: TenantRequestContext) {
    if (!context.permissions.includes(KEYS_READ) && !context.permissions.includes(WEBHOOKS_READ))
      throw new DeveloperError('permission_denied', `${KEYS_READ} permission is required`);
    const catalog = await this.store.permissionCatalog(context);
    return {
      permissions: catalog.map((permission) => ({
        ...permission,
        grantableToApiKey:
          !NON_GRANTABLE_SCOPES.has(permission.code) &&
          context.permissions.includes(permission.code),
      })),
      webhookEventTypes: [...WEBHOOK_EVENT_TYPES],
      endpoints: DEVELOPER_ENDPOINT_CATALOG.map((entry) => ({ ...entry })),
      apiKeyRateLimitPerMinute: API_KEY_RATE_LIMIT_PER_MINUTE,
      webhookSignatureHeader: WEBHOOK_SIGNATURE_HEADER,
      coverage:
        'Catalogued subset: Developer Platform endpoints only. The wider tenant API is not yet in OpenAPI.',
    };
  }

  public openApi(): Record<string, unknown> {
    return buildDeveloperOpenApi();
  }

  public async listKeys(context: TenantRequestContext) {
    this.require(context, KEYS_READ);
    const keys = await this.store.listKeys(context);
    return { items: keys.map((key) => publicKey(key, this.now())) };
  }

  public async listSubscriptions(context: TenantRequestContext) {
    this.require(context, WEBHOOKS_READ);
    const subscriptions = await this.store.listSubscriptions(context);
    return { items: subscriptions.map(publicSubscription) };
  }

  public async listDeliveries(
    context: TenantRequestContext,
    subscriptionId: string,
    pagination: { limit: number; offset: number },
  ) {
    this.require(context, WEBHOOKS_READ);
    const subscription = await this.store.subscriptionById(context, subscriptionId);
    if (!subscription)
      throw new DeveloperError('subscription_not_found', 'Webhook subscription was not found');
    const { items, total } = await this.store.listDeliveries(
      context,
      subscriptionId,
      pagination.limit,
      pagination.offset,
    );
    return { items, total, limit: pagination.limit, offset: pagination.offset };
  }

  /* ---------------------------- API keys ----------------------------- */

  /** HIGH: parks for second-person approval; secret shown once on execution. */
  public async createApiKey(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { name: string; scopes: readonly string[]; expiresAt?: string | null },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, KEYS_MANAGE);
    const name = validateDeveloperName(input.name, 'API key');
    const catalog = await this.store.permissionCatalog(context);
    const scopes = validateApiKeyScopes({
      scopes: input.scopes,
      catalog: new Set(catalog.map((permission) => permission.code)),
      creatorPermissions: context.permissions,
    });
    const expiresAt = validateApiKeyExpiry(input.expiresAt ?? null, this.now());
    const keyId = randomUUID();
    let secretOnce: string | null = null;
    const completed = await this.commands.execute(
      {
        action: 'developer.api_key.create',
        permission: KEYS_MANAGE,
        risk: 'HIGH',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'developer.api_key', id: keyId }),
        event: {
          type: 'developer.api_key.created',
          data: (_input, result) => ({
            keyId: result.id,
            name: result.name,
            prefix: result.prefix,
            scopes: result.scopes,
            expiresAt: result.expiresAt,
          }),
          dedupeKey: () => `developer.api_key.created:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const generated = generateApiKey();
          const createdAt = this.now().toISOString();
          const stored: StoredApiKey = {
            id: keyId,
            name,
            prefix: generated.prefix,
            salt: generated.salt,
            hash: generated.hash,
            scopes,
            expiresAt,
            revokedAt: null,
            lastUsedAt: null,
            createdAt,
          };
          await this.store.insertKey(transaction, context, stored);
          // Captured for the HTTP response only; never part of the
          // stored command result, audit record or outbox event.
          secretOnce = generated.key;
          return { ...publicKey(stored, this.now()) };
        },
      },
      {
        context,
        input: { name, scopes, expiresAt },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    return withSecretOnce(completed, secretOnce);
  }

  /** HIGH: parks for second-person approval. */
  public async revokeApiKey(
    context: TenantRequestContext,
    idempotencyKey: string,
    keyId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, KEYS_MANAGE);
    return this.commands.execute(
      {
        action: 'developer.api_key.revoke',
        permission: KEYS_MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'developer.api_key', id: keyId }),
        event: {
          type: 'developer.api_key.revoked',
          data: (_input, result) => ({ keyId: result.id, prefix: result.prefix }),
          dedupeKey: () => `developer.api_key.revoked:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const key = await this.store.keyIn(transaction, context, keyId);
          if (!key) throw new DeveloperError('key_not_found', 'API key was not found');
          if (key.revokedAt)
            throw new DeveloperError('invalid_state', 'This API key is already revoked.');
          const revokedAt = this.now().toISOString();
          await this.store.revokeKey(transaction, context, keyId, revokedAt);
          return { ...publicKey({ ...key, revokedAt }, this.now()) };
        },
      },
      {
        context,
        input: { keyId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /* ------------------------- webhook subscriptions -------------------- */

  /** HIGH: parks for approval; signing secret shown once on execution. */
  public async createSubscription(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { name: string; url: string; eventTypes: readonly string[] },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, WEBHOOKS_MANAGE);
    const name = validateDeveloperName(input.name, 'Webhook');
    const { url } = validateWebhookUrl(input.url);
    const eventTypes = validateWebhookEventTypes(input.eventTypes);
    const master = await this.signingMaster();
    const subscriptionId = randomUUID();
    let secretOnce: string | null = null;
    const completed = await this.commands.execute(
      {
        action: 'developer.webhook.create',
        permission: WEBHOOKS_MANAGE,
        risk: 'HIGH',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'developer.webhook_subscription', id: subscriptionId }),
        event: {
          type: 'developer.webhook.created',
          data: (_input, result) => ({
            subscriptionId: result.id,
            name: result.name,
            url: result.url,
            eventTypes: result.eventTypes,
          }),
          dedupeKey: () => `developer.webhook.created:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const salt = generateWebhookSalt();
          const secret = deriveWebhookSecret({
            masterSecret: master,
            tenantId: context.tenantId,
            subscriptionId,
            salt,
          });
          const timestamp = this.now().toISOString();
          const stored: StoredSubscription = {
            id: subscriptionId,
            name,
            url,
            eventTypes,
            status: 'active',
            secretSalt: salt,
            secretFingerprint: webhookSecretFingerprint(secret),
            consecutiveFailures: 0,
            disabledReason: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          await this.store.insertSubscription(transaction, context, stored);
          secretOnce = secret;
          return { ...publicSubscription(stored) };
        },
      },
      {
        context,
        input: { name, url, eventTypes },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    return withSecretOnce(completed, secretOnce);
  }

  /** HIGH: rotating replaces the salt; the new secret is shown once. */
  public async rotateSubscriptionSecret(
    context: TenantRequestContext,
    idempotencyKey: string,
    subscriptionId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, WEBHOOKS_MANAGE);
    const master = await this.signingMaster();
    let secretOnce: string | null = null;
    const completed = await this.commands.execute(
      {
        action: 'developer.webhook.rotate_secret',
        permission: WEBHOOKS_MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'developer.webhook_subscription', id: subscriptionId }),
        event: {
          type: 'developer.webhook.secret_rotated',
          data: (_input, result) => ({
            subscriptionId: result.id,
            secretFingerprint: result.secretFingerprint,
          }),
          dedupeKey: () => `developer.webhook.secret_rotated:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const subscription = await this.requireSubscription(transaction, context, subscriptionId);
          const salt = generateWebhookSalt();
          const secret = deriveWebhookSecret({
            masterSecret: master,
            tenantId: context.tenantId,
            subscriptionId,
            salt,
          });
          const fingerprint = webhookSecretFingerprint(secret);
          await this.store.updateSubscription(transaction, context, subscriptionId, {
            secretSalt: salt,
            secretFingerprint: fingerprint,
          });
          secretOnce = secret;
          return {
            ...publicSubscription({
              ...subscription,
              secretSalt: salt,
              secretFingerprint: fingerprint,
            }),
          };
        },
      },
      {
        context,
        input: { subscriptionId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
    return withSecretOnce(completed, secretOnce);
  }

  /** MEDIUM: disabling stops delivery immediately. */
  public async setSubscriptionStatus(
    context: TenantRequestContext,
    idempotencyKey: string,
    subscriptionId: string,
    status: 'active' | 'disabled',
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, WEBHOOKS_MANAGE);
    const action = status === 'disabled' ? 'developer.webhook.disable' : 'developer.webhook.enable';
    return this.commands.execute(
      {
        action,
        permission: WEBHOOKS_MANAGE,
        risk: 'MEDIUM',
        resource: () => ({ type: 'developer.webhook_subscription', id: subscriptionId }),
        event: {
          type: status === 'disabled' ? 'developer.webhook.disabled' : 'developer.webhook.enabled',
          data: (_input, result) => ({ subscriptionId: result.id, status: result.status }),
          dedupeKey: () => `${action}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const subscription = await this.requireSubscription(transaction, context, subscriptionId);
          if (subscription.status === status)
            throw new DeveloperError(
              'invalid_state',
              status === 'disabled'
                ? 'This webhook is already disabled.'
                : 'This webhook is already active.',
            );
          const patch =
            status === 'disabled'
              ? { status, disabledReason: 'Disabled by a team member' }
              : { status, disabledReason: null, consecutiveFailures: 0 };
          await this.store.updateSubscription(transaction, context, subscriptionId, patch);
          return { ...publicSubscription({ ...subscription, ...patch }) };
        },
      },
      { context, input: { subscriptionId, status }, idempotencyKey },
    );
  }

  /**
   * MEDIUM: queues a signed test delivery. The provider call happens in
   * the worker after this command commits, never inside the transaction.
   */
  public async testSubscription(
    context: TenantRequestContext,
    idempotencyKey: string,
    subscriptionId: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, WEBHOOKS_MANAGE);
    const deliveryId = randomUUID();
    return this.commands.execute(
      {
        action: 'developer.webhook.test',
        permission: WEBHOOKS_MANAGE,
        risk: 'MEDIUM',
        resource: () => ({ type: 'developer.webhook_subscription', id: subscriptionId }),
        event: {
          type: 'developer.webhook.test_requested',
          data: (_input, result) => ({
            subscriptionId,
            deliveryId: result.deliveryId,
          }),
          dedupeKey: () => `developer.webhook.test_requested:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const subscription = await this.requireSubscription(transaction, context, subscriptionId);
          if (subscription.status !== 'active')
            throw new DeveloperError(
              'invalid_state',
              'This webhook is disabled. Enable it before sending a test.',
            );
          await this.store.insertDelivery(transaction, context, {
            id: deliveryId,
            subscriptionId,
            eventType: 'developer.webhook.test',
            payload: {
              id: deliveryId,
              type: 'developer.webhook.test',
              version: 1,
              tenantId: context.tenantId,
              occurredAt: this.now().toISOString(),
              source: 'developer',
              resource: { type: 'developer.webhook_subscription', id: subscriptionId },
              data: { message: 'Test event from the Developer Platform.' },
            },
          });
          return { deliveryId, subscriptionId, status: 'pending' };
        },
      },
      { context, input: { subscriptionId }, idempotencyKey },
    );
  }

  /* ------------------------- key authentication ----------------------- */

  /**
   * Resolves a presented API key to a scoped SERVICE tenant context.
   * Throws a plain Error for every failure mode (unknown prefix, wrong
   * secret, revoked, expired, tenant mismatch) so callers map all of
   * them to the same 401 and nothing about the key leaks.
   */
  public async authenticateApiKey(input: {
    token: string;
    tenantIdHint: string | undefined;
    correlationId: string;
  }): Promise<ApiKeyAuthContext> {
    const parsed = parseApiKey(input.token);
    if (!parsed) throw new Error('Invalid API key');
    const row = await this.store.resolveKeyByPrefix(parsed.prefix);
    if (!row || !verifyApiKeySecret(row.salt, row.hash, parsed.secret))
      throw new Error('Invalid API key');
    if (apiKeyState(row, this.now()) !== 'active') throw new Error('Invalid API key');
    if (input.tenantIdHint && input.tenantIdHint !== row.tenantId)
      throw new Error('Invalid API key');
    const lastUsed = row.lastUsedAt ? new Date(row.lastUsedAt).getTime() : 0;
    if (this.now().getTime() - lastUsed > 60_000) {
      // Best-effort bookkeeping; never fail authentication on it.
      await this.store
        .touchKey(row.tenantId, row.keyId, input.correlationId)
        .catch(() => undefined);
    }
    return {
      tenantId: row.tenantId,
      // Like the AI service identity: actorId stays null because
      // approval_requests.requested_by references identity.users; the
      // stable subject binds approval requests to this key (only it can
      // execute them after a second person decides) and identifies the
      // key in audit snapshots. The key id rides along as apiKeyId.
      actorId: null,
      subject: `api-key:${parsed.prefix}`,
      requestId: input.correlationId,
      correlationId: input.correlationId,
      permissions: row.scopes,
      actorType: 'SERVICE',
      authKind: 'api_key',
      apiKeyId: row.keyId,
      apiKeyPrefix: parsed.prefix,
    };
  }

  private async signingMaster(): Promise<string> {
    try {
      const resolved = await this.secrets.resolve(WEBHOOK_SIGNING_MASTER_REFERENCE);
      return resolved.reveal();
    } catch {
      throw new DeveloperError(
        'signing_not_configured',
        'Webhook signing is not configured on this deployment yet. Ask the operator to set the signing master secret, then try again.',
      );
    }
  }

  private async requireSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription> {
    const subscription = await this.store.subscriptionIn(transaction, context, subscriptionId);
    if (!subscription)
      throw new DeveloperError('subscription_not_found', 'Webhook subscription was not found');
    return subscription;
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new DeveloperError('permission_denied', `${permission} permission is required`);
  }
}

/**
 * Attaches the one-time secret to the executed response only. On an
 * idempotent replay the secret no longer exists anywhere, and the
 * response says so instead of pretending otherwise.
 */
function withSecretOnce(
  completed: CommandResult<Record<string, unknown>>,
  secretOnce: string | null,
): CommandResult<Record<string, unknown>> {
  if (secretOnce && !completed.replayed)
    return { ...completed, result: { ...completed.result, secretOnce } };
  return {
    ...completed,
    result: {
      ...completed.result,
      secretOnce: null,
      secretNote:
        'The secret was shown once when this was first created and cannot be shown again. Create a new one if it was lost.',
    },
  };
}

/* ------------------------------------------------------------------ */
/* SQL store                                                           */
/* ------------------------------------------------------------------ */

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  key_salt: string;
  key_hash: string;
  scopes: string[];
  expires_at: string | Date | null;
  revoked_at: string | Date | null;
  last_used_at: string | Date | null;
  created_at: string | Date;
}

interface SubscriptionRow {
  id: string;
  name: string;
  url: string;
  event_types: string[];
  status: 'active' | 'disabled';
  secret_salt: string;
  secret_fingerprint: string;
  consecutive_failures: number;
  disabled_reason: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

interface DeliveryRow {
  id: string;
  subscription_id: string;
  event_id: string | null;
  event_type: string;
  status: 'pending' | 'delivered' | 'dead';
  attempts: number;
  next_attempt_at: string | Date;
  last_status_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  delivered_at: string | Date | null;
  created_at: string | Date;
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function keyFromRow(row: KeyRow): StoredApiKey {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    salt: row.key_salt,
    hash: row.key_hash,
    scopes: row.scopes,
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    lastUsedAt: iso(row.last_used_at),
    createdAt: iso(row.created_at) as string,
  };
}

function subscriptionFromRow(row: SubscriptionRow): StoredSubscription {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    eventTypes: row.event_types,
    status: row.status,
    secretSalt: row.secret_salt,
    secretFingerprint: row.secret_fingerprint,
    consecutiveFailures: row.consecutive_failures,
    disabledReason: row.disabled_reason,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

const KEY_COLUMNS = `id, name, prefix, key_salt, key_hash, scopes,
  expires_at, revoked_at, last_used_at, created_at`;
const SUBSCRIPTION_COLUMNS = `id, name, url, event_types, status, secret_salt,
  secret_fingerprint, consecutive_failures, disabled_reason, created_at, updated_at`;
const DELIVERY_COLUMNS = `id, subscription_id, event_id, event_type, status,
  attempts, next_attempt_at, last_status_code, last_latency_ms, last_error,
  delivered_at, created_at`;

class SqlDeveloperStore implements DeveloperStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async permissionCatalog(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{ code: string; category: string; description: string }>`
        select code, category, description from identity.permissions
        order by category, code`.execute(transaction);
      return result.rows;
    });
  }

  public async listKeys(context: TenantRequestContext): Promise<StoredApiKey[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<KeyRow>`
        select ${sql.raw(KEY_COLUMNS)} from developer.api_keys
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc`.execute(transaction);
      return result.rows.map(keyFromRow);
    });
  }

  public async keyIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    keyId: string,
  ): Promise<StoredApiKey | null> {
    const result = await sql<KeyRow>`
      select ${sql.raw(KEY_COLUMNS)} from developer.api_keys
      where tenant_id = ${context.tenantId}::uuid and id = ${keyId}::uuid`.execute(transaction);
    const row = result.rows[0];
    return row ? keyFromRow(row) : null;
  }

  public async insertKey(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    key: StoredApiKey,
  ): Promise<void> {
    await sql`
      insert into developer.api_keys (
        id, tenant_id, name, prefix, key_salt, key_hash, scopes,
        expires_at, created_by_user_id
      ) values (
        ${key.id}::uuid, ${context.tenantId}::uuid, ${key.name}, ${key.prefix},
        ${key.salt}, ${key.hash}, ${key.scopes}::text[],
        ${key.expiresAt}::timestamptz, ${context.actorId}::uuid
      )`.execute(transaction);
  }

  public async revokeKey(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    keyId: string,
    revokedAt: string,
  ): Promise<void> {
    await sql`
      update developer.api_keys set revoked_at = ${revokedAt}::timestamptz
      where tenant_id = ${context.tenantId}::uuid and id = ${keyId}::uuid
        and revoked_at is null`.execute(transaction);
  }

  public async listSubscriptions(context: TenantRequestContext): Promise<StoredSubscription[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<SubscriptionRow>`
        select ${sql.raw(SUBSCRIPTION_COLUMNS)} from developer.webhook_subscriptions
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc`.execute(transaction);
      return result.rows.map(subscriptionFromRow);
    });
  }

  public async subscriptionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null> {
    const result = await sql<SubscriptionRow>`
      select ${sql.raw(SUBSCRIPTION_COLUMNS)} from developer.webhook_subscriptions
      where tenant_id = ${context.tenantId}::uuid and id = ${subscriptionId}::uuid`.execute(
      transaction,
    );
    const row = result.rows[0];
    return row ? subscriptionFromRow(row) : null;
  }

  public async subscriptionById(
    context: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null> {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.subscriptionIn(transaction, context, subscriptionId),
    );
  }

  public async insertSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscription: StoredSubscription,
  ): Promise<void> {
    await sql`
      insert into developer.webhook_subscriptions (
        id, tenant_id, name, url, event_types, status, secret_salt,
        secret_reference, secret_fingerprint, created_by_user_id
      ) values (
        ${subscription.id}::uuid, ${context.tenantId}::uuid, ${subscription.name},
        ${subscription.url}, ${subscription.eventTypes}::text[], ${subscription.status},
        ${subscription.secretSalt}, ${WEBHOOK_SIGNING_MASTER_REFERENCE},
        ${subscription.secretFingerprint}, ${context.actorId}::uuid
      )`.execute(transaction);
  }

  public async updateSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscriptionId: string,
    patch: Partial<
      Pick<
        StoredSubscription,
        'status' | 'secretSalt' | 'secretFingerprint' | 'consecutiveFailures' | 'disabledReason'
      >
    >,
  ): Promise<void> {
    await sql`
      update developer.webhook_subscriptions set
        status = coalesce(${patch.status ?? null}, status),
        secret_salt = coalesce(${patch.secretSalt ?? null}, secret_salt),
        secret_fingerprint = coalesce(${patch.secretFingerprint ?? null}, secret_fingerprint),
        consecutive_failures = coalesce(
          ${patch.consecutiveFailures ?? null}, consecutive_failures
        ),
        disabled_reason = case
          when ${patch.status ?? null} = 'active' then null
          else coalesce(${patch.disabledReason ?? null}, disabled_reason)
        end
      where tenant_id = ${context.tenantId}::uuid and id = ${subscriptionId}::uuid`.execute(
      transaction,
    );
  }

  public async insertDelivery(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    delivery: { id: string; subscriptionId: string; eventType: string; payload: unknown },
  ): Promise<void> {
    await sql`
      insert into developer.webhook_deliveries (
        id, tenant_id, subscription_id, event_id, event_type, payload
      ) values (
        ${delivery.id}::uuid, ${context.tenantId}::uuid,
        ${delivery.subscriptionId}::uuid, null, ${delivery.eventType},
        ${JSON.stringify(delivery.payload)}::jsonb
      )`.execute(transaction);
  }

  public async listDeliveries(
    context: TenantRequestContext,
    subscriptionId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: WebhookDeliveryRecord[]; total: number }> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const items = await sql<DeliveryRow>`
        select ${sql.raw(DELIVERY_COLUMNS)} from developer.webhook_deliveries
        where tenant_id = ${context.tenantId}::uuid
          and subscription_id = ${subscriptionId}::uuid
        order by created_at desc, id desc
        limit ${limit} offset ${offset}`.execute(transaction);
      const count = await sql<{ total: string }>`
        select count(*)::text as total from developer.webhook_deliveries
        where tenant_id = ${context.tenantId}::uuid
          and subscription_id = ${subscriptionId}::uuid`.execute(transaction);
      return {
        items: items.rows.map((row) => ({
          id: row.id,
          subscriptionId: row.subscription_id,
          eventId: row.event_id,
          eventType: row.event_type,
          status: row.status,
          attempts: row.attempts,
          nextAttemptAt: iso(row.next_attempt_at) as string,
          lastStatusCode: row.last_status_code,
          lastLatencyMs: row.last_latency_ms,
          lastError: row.last_error,
          deliveredAt: iso(row.delivered_at),
          createdAt: iso(row.created_at) as string,
        })),
        total: Number(count.rows[0]?.total ?? 0),
      };
    });
  }

  public async resolveKeyByPrefix(prefix: string): Promise<ResolvedApiKeyRow | null> {
    // Pre-tenant narrow resolver (SECURITY DEFINER, migration 0060).
    const result = await sql<{
      tenant_id: string;
      key_id: string;
      key_salt: string;
      key_hash: string;
      scopes: string[];
      expires_at: string | Date | null;
      revoked_at: string | Date | null;
      last_used_at: string | Date | null;
    }>`select * from developer.resolve_api_key(${prefix})`.execute(this.database);
    const row = result.rows[0];
    if (!row) return null;
    return {
      tenantId: row.tenant_id,
      keyId: row.key_id,
      salt: row.key_salt,
      hash: row.key_hash,
      scopes: row.scopes,
      expiresAt: iso(row.expires_at),
      revokedAt: iso(row.revoked_at),
      lastUsedAt: iso(row.last_used_at),
    };
  }

  public async touchKey(tenantId: string, keyId: string, requestId: string): Promise<void> {
    await withTenantTransaction(
      this.database,
      { tenantId, actorId: keyId, subject: 'api-key', requestId },
      async (transaction) => {
        await sql`
          update developer.api_keys set last_used_at = now()
          where tenant_id = ${tenantId}::uuid and id = ${keyId}::uuid
            and (last_used_at is null or last_used_at < now() - interval '60 seconds')`.execute(
          transaction,
        );
      },
    );
  }
}
