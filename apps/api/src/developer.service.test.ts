import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ResolvedSecret, parseSecretReference, type SecretResolver } from '@platform/connectors';
import type {
  CommandDefinition,
  CommandExecutor,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase, PlatformTransaction } from '@platform/database';
import { DeveloperError } from '@platform/developer';
import {
  DeveloperService,
  type DeveloperStore,
  type ResolvedApiKeyRow,
  type WebhookDeliveryRecord,
} from './developer.service.js';

const TENANT_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const TENANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const NOW = new Date('2026-12-14T08:00:00.000Z');
const PERMISSIONS = [
  'developer.api_keys.read',
  'developer.api_keys.manage',
  'developer.webhooks.read',
  'developer.webhooks.manage',
  'crm.customers.read',
  'tickets.read',
];
const CATALOG = [
  ...PERMISSIONS,
  'crm.customers.write',
  'policy.approvals.decide',
  'billing.manage',
].map((code) => ({ code, category: 'test', description: code }));

function context(
  tenantId: string,
  permissions: readonly string[] = PERMISSIONS,
): TenantRequestContext {
  return {
    tenantId,
    actorId: 'aaaaaaaa-0000-0000-0000-000000000999',
    subject: 'member-1',
    requestId: 'request-1',
    correlationId: 'correlation-1',
    actorType: 'USER',
    permissions,
  } as TenantRequestContext;
}

type StoredKey = Awaited<ReturnType<DeveloperStore['listKeys']>>[number];
type StoredSubscription = Awaited<ReturnType<DeveloperStore['listSubscriptions']>>[number];

/**
 * Tenant-keyed fixture store mirroring the SQL store's contract (tenant
 * predicate on every read/write; prefix resolution is the one
 * cross-tenant lookup). SQL-level RLS proof is owed to CI.
 */
class FixtureStore implements DeveloperStore {
  public readonly keys = new Map<string, StoredKey & { tenantId: string }>();
  public readonly subscriptions = new Map<string, StoredSubscription & { tenantId: string }>();
  public readonly deliveries: (WebhookDeliveryRecord & { tenantId: string })[] = [];
  public readonly touched: string[] = [];

  public permissionCatalog(): Promise<typeof CATALOG> {
    return Promise.resolve(CATALOG);
  }
  public listKeys(ctx: TenantRequestContext): Promise<StoredKey[]> {
    return Promise.resolve([...this.keys.values()].filter((key) => key.tenantId === ctx.tenantId));
  }
  public keyIn(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    keyId: string,
  ): Promise<StoredKey | null> {
    const key = this.keys.get(keyId);
    return Promise.resolve(key && key.tenantId === ctx.tenantId ? key : null);
  }
  public insertKey(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    key: StoredKey,
  ): Promise<void> {
    this.keys.set(key.id, { ...key, tenantId: ctx.tenantId });
    return Promise.resolve();
  }
  public revokeKey(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    keyId: string,
    revokedAt: string,
  ): Promise<void> {
    const key = this.keys.get(keyId);
    if (key && key.tenantId === ctx.tenantId) key.revokedAt = revokedAt;
    return Promise.resolve();
  }
  public listSubscriptions(ctx: TenantRequestContext): Promise<StoredSubscription[]> {
    return Promise.resolve(
      [...this.subscriptions.values()].filter((sub) => sub.tenantId === ctx.tenantId),
    );
  }
  public subscriptionIn(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null> {
    const sub = this.subscriptions.get(subscriptionId);
    return Promise.resolve(sub && sub.tenantId === ctx.tenantId ? sub : null);
  }
  public subscriptionById(
    ctx: TenantRequestContext,
    subscriptionId: string,
  ): Promise<StoredSubscription | null> {
    return this.subscriptionIn({} as PlatformTransaction, ctx, subscriptionId);
  }
  public insertSubscription(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    subscription: StoredSubscription,
  ): Promise<void> {
    this.subscriptions.set(subscription.id, { ...subscription, tenantId: ctx.tenantId });
    return Promise.resolve();
  }
  public updateSubscription(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    subscriptionId: string,
    patch: Partial<StoredSubscription>,
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (sub && sub.tenantId === ctx.tenantId) Object.assign(sub, patch);
    return Promise.resolve();
  }
  public insertDelivery(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    delivery: { id: string; subscriptionId: string; eventType: string; payload: unknown },
  ): Promise<void> {
    this.deliveries.push({
      id: delivery.id,
      tenantId: ctx.tenantId,
      subscriptionId: delivery.subscriptionId,
      eventId: null,
      eventType: delivery.eventType,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW.toISOString(),
      lastStatusCode: null,
      lastLatencyMs: null,
      lastError: null,
      deliveredAt: null,
      createdAt: NOW.toISOString(),
    });
    return Promise.resolve();
  }
  public listDeliveries(
    ctx: TenantRequestContext,
    subscriptionId: string,
    limit: number,
    offset: number,
  ) {
    const items = this.deliveries.filter(
      (delivery) =>
        delivery.tenantId === ctx.tenantId && delivery.subscriptionId === subscriptionId,
    );
    return Promise.resolve({ items: items.slice(offset, offset + limit), total: items.length });
  }
  public resolveKeyByPrefix(prefix: string): Promise<ResolvedApiKeyRow | null> {
    const key = [...this.keys.values()].find((candidate) => candidate.prefix === prefix);
    if (!key) return Promise.resolve(null);
    return Promise.resolve({
      tenantId: key.tenantId,
      keyId: key.id,
      salt: key.salt,
      hash: key.hash,
      scopes: key.scopes,
      expiresAt: key.expiresAt,
      revokedAt: key.revokedAt,
      lastUsedAt: key.lastUsedAt,
    });
  }
  public touchKey(_tenantId: string, keyId: string): Promise<void> {
    this.touched.push(keyId);
    const key = this.keys.get(keyId);
    if (key) key.lastUsedAt = NOW.toISOString();
    return Promise.resolve();
  }
}

interface RecordedCommand {
  action: string;
  permission: string;
  risk: string;
  eventType: string;
  storedResult: Record<string, unknown> | null;
}

/** Mirrors CommandExecutor: HIGH parks without approval; replay is stored. */
function fakeExecutor(commands: RecordedCommand[]): CommandExecutor {
  const completed = new Map<string, CommandResult<Record<string, unknown>>>();
  return {
    execute: async (
      definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>,
      request: { idempotencyKey: string; approvalId?: string },
    ): Promise<CommandResult<Record<string, unknown>>> => {
      const record: RecordedCommand = {
        action: definition.action,
        permission: definition.permission,
        risk: definition.risk,
        eventType: definition.event.type,
        storedResult: null,
      };
      commands.push(record);
      const replayKey = `${definition.action}:${request.idempotencyKey}`;
      const replay = completed.get(replayKey);
      if (replay) return { ...replay, replayed: true };
      if (definition.risk === 'HIGH' && !request.approvalId)
        throw new Error(`approval_required:${definition.action}`);
      const result = await definition.execute({} as PlatformTransaction);
      record.storedResult = result;
      const outcome = { result, status: 200, replayed: false };
      completed.set(replayKey, outcome);
      return outcome;
    },
  } as unknown as CommandExecutor;
}

const testSecrets: SecretResolver = {
  resolve: (reference: string) =>
    Promise.resolve(
      new ResolvedSecret('test-signing-master-not-real', parseSecretReference(reference)),
    ),
};

function harness(secrets: SecretResolver = testSecrets) {
  const store = new FixtureStore();
  const commands: RecordedCommand[] = [];
  const service = new DeveloperService(
    {} as PlatformDatabase,
    fakeExecutor(commands),
    secrets,
    store,
    () => NOW,
  );
  return { store, commands, service };
}

const IDEM = 'idempotency-key-0001';
const APPROVAL = 'approval-1';

void describe('api key lifecycle', () => {
  void it('create is HIGH, parks without approval, and shows the secret once', async () => {
    const { service, commands, store } = harness();
    await assert.rejects(
      () =>
        service.createApiKey(context(TENANT_A), IDEM, {
          name: 'CRM sync',
          scopes: ['crm.customers.read'],
        }),
      /approval_required:developer\.api_key\.create/,
    );
    assert.equal(store.keys.size, 0);

    const created = await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'CRM sync', scopes: ['crm.customers.read', 'tickets.read'] },
      APPROVAL,
    );
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    assert.equal(commands.at(-1)?.permission, 'developer.api_keys.manage');
    const secret = created.result.secretOnce;
    assert.equal(typeof secret, 'string');
    assert.ok((secret as string).startsWith('prn_live_'));
    // The stored command result (idempotency/audit/outbox) has no secret.
    assert.equal(JSON.stringify(commands.at(-1)?.storedResult).includes(secret as string), false);
    assert.equal('secretOnce' in (commands.at(-1)?.storedResult ?? {}), false);

    // Idempotent replay cannot re-show the secret.
    const replay = await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'CRM sync', scopes: ['crm.customers.read', 'tickets.read'] },
      APPROVAL,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.result.secretOnce, null);
    assert.match(String(replay.result.secretNote), /shown once/);
  });

  void it('rejects scope widening and non-grantable scopes before any command', async () => {
    const { service, commands } = harness();
    await assert.rejects(
      () =>
        service.createApiKey(
          context(TENANT_A),
          IDEM,
          { name: 'Wide', scopes: ['crm.customers.write'] },
          APPROVAL,
        ),
      (error: unknown) => error instanceof DeveloperError && error.code === 'invalid_input',
    );
    await assert.rejects(
      () =>
        service.createApiKey(
          context(TENANT_A, [...PERMISSIONS, 'policy.approvals.decide']),
          IDEM,
          { name: 'Approver', scopes: ['policy.approvals.decide'] },
          APPROVAL,
        ),
      DeveloperError,
    );
    assert.equal(commands.length, 0);
  });

  void it('revoke is HIGH and a revoked key no longer authenticates', async () => {
    const { service, commands } = harness();
    const created = await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'CRM sync', scopes: ['crm.customers.read'] },
      APPROVAL,
    );
    const token = created.result.secretOnce as string;
    const keyId = created.result.id as string;

    await assert.rejects(
      () => service.revokeApiKey(context(TENANT_A), 'idempotency-key-0002', keyId),
      /approval_required:developer\.api_key\.revoke/,
    );
    const revoked = await service.revokeApiKey(
      context(TENANT_A),
      'idempotency-key-0002',
      keyId,
      APPROVAL,
    );
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    assert.equal(revoked.result.state, 'revoked');
    await assert.rejects(
      () => service.authenticateApiKey({ token, tenantIdHint: undefined, correlationId: 'corr-1' }),
      /Invalid API key/,
    );
  });

  void it('lists keys for the tenant only, without salt or hash', async () => {
    const { service } = harness();
    await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'A key', scopes: ['tickets.read'] },
      APPROVAL,
    );
    const listA = await service.listKeys(context(TENANT_A));
    const listB = await service.listKeys(context(TENANT_B));
    assert.equal(listA.items.length, 1);
    assert.equal(listB.items.length, 0);
    assert.equal('hash' in (listA.items[0] ?? {}), false);
    assert.equal('salt' in (listA.items[0] ?? {}), false);
  });
});

void describe('api key authentication', () => {
  void it('resolves tenant and scopes, touches last-used, rejects tenant mismatch', async () => {
    const { service, store } = harness();
    const created = await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'CRM sync', scopes: ['crm.customers.read'] },
      APPROVAL,
    );
    const token = created.result.secretOnce as string;
    const auth = await service.authenticateApiKey({
      token,
      tenantIdHint: undefined,
      correlationId: 'corr-1',
    });
    assert.equal(auth.tenantId, TENANT_A);
    assert.equal(auth.actorType, 'SERVICE');
    // Null actorId (approval requested_by FKs identity.users); the
    // stable subject binds approvals to this key, like the AI identity.
    assert.equal(auth.actorId, null);
    assert.match(auth.subject, /^api-key:prn_live_/);
    assert.deepEqual(auth.permissions, ['crm.customers.read']);
    assert.equal(auth.apiKeyId, created.result.id);
    assert.deepEqual(store.touched, [created.result.id]);

    await assert.rejects(
      () => service.authenticateApiKey({ token, tenantIdHint: TENANT_B, correlationId: 'corr-2' }),
      /Invalid API key/,
    );
    await assert.rejects(
      () =>
        service.authenticateApiKey({
          token: `${token.slice(0, -2)}xx`,
          tenantIdHint: undefined,
          correlationId: 'corr-3',
        }),
      /Invalid API key/,
    );
  });

  void it('rejects an expired key', async () => {
    const { service, store } = harness();
    const created = await service.createApiKey(
      context(TENANT_A),
      IDEM,
      { name: 'Short', scopes: ['tickets.read'], expiresAt: '2026-12-20T00:00:00.000Z' },
      APPROVAL,
    );
    const stored = store.keys.get(created.result.id as string);
    assert.ok(stored);
    stored.expiresAt = '2026-12-13T00:00:00.000Z';
    await assert.rejects(
      () =>
        service.authenticateApiKey({
          token: created.result.secretOnce as string,
          tenantIdHint: undefined,
          correlationId: 'corr-1',
        }),
      /Invalid API key/,
    );
  });
});

void describe('webhook subscriptions', () => {
  void it('create is HIGH, shows the signing secret once, stores no secret', async () => {
    const { service, commands, store } = harness();
    await assert.rejects(
      () =>
        service.createSubscription(context(TENANT_A), IDEM, {
          name: 'Tickets hook',
          url: 'https://hooks.example.com/inbound',
          eventTypes: ['tickets.record.created'],
        }),
      /approval_required:developer\.webhook\.create/,
    );
    const created = await service.createSubscription(
      context(TENANT_A),
      IDEM,
      {
        name: 'Tickets hook',
        url: 'https://hooks.example.com/inbound',
        eventTypes: ['tickets.record.created'],
      },
      APPROVAL,
    );
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    const secret = created.result.secretOnce as string;
    assert.ok(secret.startsWith('whsec_'));
    assert.equal(JSON.stringify(commands.at(-1)?.storedResult).includes(secret), false);
    const stored = [...store.subscriptions.values()][0];
    assert.ok(stored);
    assert.equal(JSON.stringify(stored).includes(secret), false);
    assert.equal(created.result.secretFingerprint, stored.secretFingerprint);
  });

  void it('rejects SSRF URLs and non-allowlisted events before any command', async () => {
    const { service, commands } = harness();
    for (const url of ['https://127.0.0.1/hook', 'http://example.com/hook']) {
      await assert.rejects(
        () =>
          service.createSubscription(
            context(TENANT_A),
            IDEM,
            { name: 'Bad', url, eventTypes: ['tickets.record.created'] },
            APPROVAL,
          ),
        DeveloperError,
      );
    }
    await assert.rejects(
      () =>
        service.createSubscription(
          context(TENANT_A),
          IDEM,
          {
            name: 'Bad',
            url: 'https://hooks.example.com/inbound',
            eventTypes: ['platform.internal'],
          },
          APPROVAL,
        ),
      DeveloperError,
    );
    assert.equal(commands.length, 0);
  });

  void it('fails closed with a plain message when signing is not configured', async () => {
    const { service } = harness({
      resolve: () => Promise.reject(new Error('missing')),
    });
    await assert.rejects(
      () =>
        service.createSubscription(
          context(TENANT_A),
          IDEM,
          {
            name: 'Hook',
            url: 'https://hooks.example.com/inbound',
            eventTypes: ['tickets.record.created'],
          },
          APPROVAL,
        ),
      (error: unknown) =>
        error instanceof DeveloperError && error.code === 'signing_not_configured',
    );
  });

  void it('disable/enable/test-send are MEDIUM and tenant-isolated', async () => {
    const { service, commands, store } = harness();
    const created = await service.createSubscription(
      context(TENANT_A),
      IDEM,
      {
        name: 'Hook',
        url: 'https://hooks.example.com/inbound',
        eventTypes: ['tickets.record.created'],
      },
      APPROVAL,
    );
    const subscriptionId = created.result.id as string;

    // Cross-tenant: tenant B cannot see or act on tenant A's subscription.
    await assert.rejects(
      () =>
        service.setSubscriptionStatus(
          context(TENANT_B),
          'idempotency-key-0003',
          subscriptionId,
          'disabled',
        ),
      (error: unknown) =>
        error instanceof DeveloperError && error.code === 'subscription_not_found',
    );
    assert.equal((await service.listSubscriptions(context(TENANT_B))).items.length, 0);

    const test = await service.testSubscription(
      context(TENANT_A),
      'idempotency-key-0004',
      subscriptionId,
    );
    assert.equal(commands.at(-1)?.risk, 'MEDIUM');
    assert.equal(test.result.status, 'pending');
    assert.equal(store.deliveries.length, 1);
    assert.equal(store.deliveries[0]?.eventType, 'developer.webhook.test');

    await service.setSubscriptionStatus(
      context(TENANT_A),
      'idempotency-key-0005',
      subscriptionId,
      'disabled',
    );
    await assert.rejects(
      () => service.testSubscription(context(TENANT_A), 'idempotency-key-0006', subscriptionId),
      (error: unknown) => error instanceof DeveloperError && error.code === 'invalid_state',
    );
    const enabled = await service.setSubscriptionStatus(
      context(TENANT_A),
      'idempotency-key-0007',
      subscriptionId,
      'active',
    );
    assert.equal(enabled.result.status, 'active');
    assert.equal(enabled.result.disabledReason, null);
  });

  void it('rotate-secret is HIGH and changes the fingerprint', async () => {
    const { service, commands } = harness();
    const created = await service.createSubscription(
      context(TENANT_A),
      IDEM,
      {
        name: 'Hook',
        url: 'https://hooks.example.com/inbound',
        eventTypes: ['tickets.record.created'],
      },
      APPROVAL,
    );
    const rotated = await service.rotateSubscriptionSecret(
      context(TENANT_A),
      'idempotency-key-0008',
      created.result.id as string,
      APPROVAL,
    );
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    assert.notEqual(rotated.result.secretFingerprint, created.result.secretFingerprint);
    assert.notEqual(rotated.result.secretOnce, created.result.secretOnce);
  });
});

void describe('catalog', () => {
  void it('marks grantable permissions honestly', async () => {
    const { service } = harness();
    const catalog = await service.catalog(context(TENANT_A));
    const byCode = new Map(
      catalog.permissions.map((entry) => [entry.code, entry.grantableToApiKey]),
    );
    assert.equal(byCode.get('crm.customers.read'), true);
    assert.equal(byCode.get('crm.customers.write'), false); // not held by creator
    assert.equal(byCode.get('policy.approvals.decide'), false); // never grantable
    assert.ok(catalog.webhookEventTypes.includes('tickets.record.created'));
    assert.ok(catalog.endpoints.length > 0);
  });
});
