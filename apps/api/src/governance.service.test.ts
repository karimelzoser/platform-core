import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  CommandDefinition,
  CommandExecutor,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase, PlatformTransaction } from '@platform/database';
import type { CustomerExportDocument, ExportSection } from '@platform/governance';
import {
  GovernanceService,
  type ConsentRecord,
  type ErasureRecord,
  type ExportJobRecord,
  type GovernanceStore,
  type RetentionPolicyRecord,
} from './governance.service.js';

const TENANT_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const TENANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const CUSTOMER = 'cccccccc-0000-0000-0000-000000000003';
const NOW = new Date('2026-12-14T08:00:00.000Z');
const PERMISSIONS = [
  'governance.read',
  'governance.manage',
  'crm.customers.read',
  'crm.customers.write',
  'crm.customers.export',
  'crm.customers.delete',
];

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

interface CustomerFixture {
  tenantId: string;
  profile: Record<string, unknown>;
  messages: Record<string, unknown>[];
  orders: Record<string, unknown>[];
  consent: ConsentRecord[];
  erased: boolean;
}

/**
 * Tenant-keyed fixture mirroring the SQL store's contract: every read
 * and write is tenant-predicated, erasure anonymises identity and
 * keeps order amounts. SQL-level RLS proof is owed to CI.
 */
class FixtureStore implements GovernanceStore {
  public readonly customers = new Map<string, CustomerFixture>();
  public readonly retention = new Map<string, RetentionPolicyRecord & { tenantId: string }>();
  public readonly exports = new Map<
    string,
    { tenantId: string; job: ExportJobRecord; document: CustomerExportDocument }
  >();
  public readonly erasures = new Map<string, ErasureRecord & { tenantId: string }>();
  public dryRunRows = 0;

  public seed(tenantId: string): void {
    this.customers.set(`${tenantId}:${CUSTOMER}`, {
      tenantId,
      profile: { id: CUSTOMER, display_name: 'Amina Hassan', first_name: 'Amina' },
      messages: [{ id: 'm1', body: 'Where is my order?', direction: 'INBOUND' }],
      orders: [
        { id: 'o1', order_number: '1001', total_minor: 250000, customer_email: 'a@example.com' },
      ],
      consent: [
        {
          channel: 'WHATSAPP',
          status: 'OPTED_IN',
          source: 'provider',
          capturedAt: NOW.toISOString(),
          reason: null,
        },
      ],
      erased: false,
    });
  }

  private customer(ctx: TenantRequestContext, customerId: string): CustomerFixture | undefined {
    return this.customers.get(`${ctx.tenantId}:${customerId}`);
  }

  public listRetention(ctx: TenantRequestContext): Promise<RetentionPolicyRecord[]> {
    return Promise.resolve(
      [...this.retention.values()].filter((policy) => policy.tenantId === ctx.tenantId),
    );
  }
  public retentionIn(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    dataClass: string,
  ): Promise<RetentionPolicyRecord | null> {
    const found = this.retention.get(`${ctx.tenantId}:${dataClass}`);
    return Promise.resolve(found ?? null);
  }
  public upsertRetention(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    policy: RetentionPolicyRecord,
  ): Promise<void> {
    this.retention.set(`${ctx.tenantId}:${policy.dataClass}`, {
      ...policy,
      tenantId: ctx.tenantId,
    });
    return Promise.resolve();
  }
  public dryRunCount(): Promise<number> {
    return Promise.resolve(this.dryRunRows);
  }
  public customerExists(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    customerId: string,
  ): Promise<boolean> {
    return Promise.resolve(Boolean(this.customer(ctx, customerId)));
  }
  public gatherExportSections(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    customerId: string,
  ): Promise<Partial<Record<ExportSection, readonly unknown[]>>> {
    const customer = this.customer(ctx, customerId);
    if (!customer) return Promise.resolve({});
    return Promise.resolve({
      profile: [customer.profile],
      contactPoints: [{ channel: 'EMAIL', normalized_value: 'a@example.com' }],
      addresses: [{ city: 'Cairo', line1: '1 Nile Street' }],
      consent: customer.consent,
      conversations: [{ id: 'conv1', channel: 'WHATSAPP' }],
      messages: customer.messages,
      tickets: [{ id: 't1', title: 'Late delivery' }],
      orders: customer.orders,
      orderLines: [{ id: 'l1', title: 'Shoes', total_minor: 250000 }],
      payments: [{ id: 'p1', amount_minor: 250000, status: 'PAID' }],
      campaignHistory: [{ id: 'r1', status: 'DELIVERED' }],
      customDataRelations: [{ record_id: 'cd1', field: 'Size', value_text: '42' }],
    });
  }
  public insertExport(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    job: ExportJobRecord,
    document: CustomerExportDocument,
  ): Promise<void> {
    this.exports.set(job.id, { tenantId: ctx.tenantId, job, document });
    return Promise.resolve();
  }
  public listExports(ctx: TenantRequestContext): Promise<ExportJobRecord[]> {
    return Promise.resolve(
      [...this.exports.values()]
        .filter((entry) => entry.tenantId === ctx.tenantId)
        .map((entry) => entry.job),
    );
  }
  public exportForDownload(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    exportId: string,
  ): Promise<{ job: ExportJobRecord; document: CustomerExportDocument } | null> {
    const entry = this.exports.get(exportId);
    if (!entry || entry.tenantId !== ctx.tenantId) return Promise.resolve(null);
    entry.job = { ...entry.job, downloadCount: entry.job.downloadCount + 1 };
    return Promise.resolve({ job: entry.job, document: entry.document });
  }
  public listErasures(ctx: TenantRequestContext): Promise<ErasureRecord[]> {
    return Promise.resolve(
      [...this.erasures.values()].filter((record) => record.tenantId === ctx.tenantId),
    );
  }
  public erasureFor(ctx: TenantRequestContext, customerId: string): Promise<ErasureRecord | null> {
    const found = this.erasures.get(`${ctx.tenantId}:${customerId}`);
    return Promise.resolve(found ?? null);
  }
  public eraseCustomer(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    customerId: string,
  ): Promise<Record<string, number>> {
    const customer = this.customer(ctx, customerId);
    if (!customer) return Promise.resolve({});
    customer.profile = { id: CUSTOMER, display_name: 'Erased customer' };
    customer.messages = customer.messages.map((message) => ({
      ...message,
      body: 'Erased customer',
    }));
    // Amounts stay, identity goes.
    customer.orders = customer.orders.map((order) => ({ ...order, customer_email: null }));
    customer.consent = customer.consent.map((entry) => ({
      ...entry,
      status: 'OPTED_OUT',
      source: 'erasure',
    }));
    customer.erased = true;
    for (const entry of this.exports.values())
      if (entry.tenantId === ctx.tenantId && entry.job.customerId === customerId)
        entry.job = { ...entry.job, status: 'expired' };
    return Promise.resolve({ profile: 1, messages: 1, orders: 1, consent: 1 });
  }
  public insertErasure(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    record: ErasureRecord,
  ): Promise<void> {
    this.erasures.set(`${ctx.tenantId}:${record.customerId}`, {
      ...record,
      tenantId: ctx.tenantId,
    });
    return Promise.resolve();
  }
  public listConsent(ctx: TenantRequestContext, customerId: string): Promise<ConsentRecord[]> {
    return Promise.resolve(this.customer(ctx, customerId)?.consent ?? []);
  }
  public upsertConsent(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    customerId: string,
    consent: { channel: string; status: string; source: string; reason: string | null },
  ): Promise<void> {
    const customer = this.customer(ctx, customerId);
    if (customer)
      customer.consent = [
        { ...consent, capturedAt: NOW.toISOString() },
        ...customer.consent.filter((entry) => entry.channel !== consent.channel),
      ];
    return Promise.resolve();
  }
  public recentPurges(): Promise<{ dataClass: string; deletedCount: number; createdAt: string }[]> {
    return Promise.resolve([]);
  }
}

interface RecordedCommand {
  action: string;
  permission: string;
  risk: string;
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

function harness() {
  const store = new FixtureStore();
  store.seed(TENANT_A);
  const commands: RecordedCommand[] = [];
  const service = new GovernanceService(
    {} as PlatformDatabase,
    fakeExecutor(commands),
    store,
    () => NOW,
  );
  return { store, commands, service };
}

const IDEM = 'idempotency-key-0001';
const APPROVAL = 'approval-1';

void describe('customer export', () => {
  void it('is HIGH, parks without approval, and the stored result has no payload', async () => {
    const { service, commands, store } = harness();
    await assert.rejects(
      () => service.createExport(context(TENANT_A), IDEM, CUSTOMER),
      /approval_required/u,
    );
    const created = await service.createExport(context(TENANT_A), IDEM, CUSTOMER, APPROVAL);
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    assert.equal(commands.at(-1)?.permission, 'crm.customers.export');
    assert.ok(!JSON.stringify(commands.at(-1)?.storedResult).includes('Amina'));
    assert.ok(!JSON.stringify(created.result).includes('a@example.com'));

    const exportId = created.result.id as string;
    const downloaded = await service.downloadExport(context(TENANT_A), 'download-1', exportId);
    const document = downloaded.result.document as CustomerExportDocument;
    assert.equal(document.format, 'platform.customer-export');
    // Completeness: every populated area of the fixture is present.
    for (const section of [
      'profile',
      'contactPoints',
      'addresses',
      'consent',
      'conversations',
      'messages',
      'tickets',
      'orders',
      'orderLines',
      'payments',
      'campaignHistory',
      'customDataRelations',
    ] as const)
      assert.equal(document.counts[section], 1, section);
    assert.equal(store.exports.get(exportId)?.job.downloadCount, 1);
  });

  void it('tenant isolation: another tenant cannot export or download', async () => {
    const { service } = harness();
    await assert.rejects(
      () => service.createExport(context(TENANT_B), IDEM, CUSTOMER, APPROVAL),
      /not found/u,
    );
    const created = await service.createExport(context(TENANT_A), IDEM, CUSTOMER, APPROVAL);
    await assert.rejects(
      () => service.downloadExport(context(TENANT_B), 'download-b', created.result.id as string),
      /not found/u,
    );
  });
});

void describe('customer erasure', () => {
  void it('is HIGH, anonymises identity, keeps amounts, and is idempotent', async () => {
    const { service, commands, store } = harness();
    await assert.rejects(
      () => service.eraseCustomer(context(TENANT_A), IDEM, CUSTOMER),
      /approval_required/u,
    );
    const erased = await service.eraseCustomer(context(TENANT_A), IDEM, CUSTOMER, APPROVAL);
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    assert.equal(commands.at(-1)?.permission, 'crm.customers.delete');
    // Content-free: no erased values in the stored result.
    assert.ok(!JSON.stringify(erased.result).includes('Amina'));
    const customer = store.customers.get(`${TENANT_A}:${CUSTOMER}`);
    assert.ok(customer);
    assert.equal(customer.profile.display_name, 'Erased customer');
    assert.equal(customer.messages[0]?.body, 'Erased customer');
    assert.equal(customer.orders[0]?.total_minor, 250000);
    assert.equal(customer.orders[0]?.customer_email, null);
    assert.equal(customer.consent[0]?.status, 'OPTED_OUT');

    const again = await service.eraseCustomer(context(TENANT_A), 'another-key', CUSTOMER);
    assert.equal(again.result.alreadyErased, true);
    assert.equal(again.result.id, erased.result.id);
  });
});

void describe('retention policies', () => {
  void it('enabling is HIGH, disabling is MEDIUM, below-floor is refused', async () => {
    const { service, commands } = harness();
    await assert.rejects(
      () =>
        service.setRetention(context(TENANT_A), IDEM, {
          dataClass: 'messages',
          enabled: true,
          retainDays: 90,
        }),
      /approval_required/u,
    );
    await service.setRetention(
      context(TENANT_A),
      IDEM,
      { dataClass: 'messages', enabled: true, retainDays: 90 },
      APPROVAL,
    );
    assert.equal(commands.at(-1)?.risk, 'HIGH');
    await service.setRetention(context(TENANT_A), 'disable-key', {
      dataClass: 'messages',
      enabled: false,
      retainDays: null,
    });
    assert.equal(commands.at(-1)?.risk, 'MEDIUM');
    await assert.rejects(
      () =>
        service.setRetention(
          context(TENANT_A),
          'floor-key',
          { dataClass: 'audit', enabled: true, retainDays: 30 },
          APPROVAL,
        ),
      /at least 365 days/u,
    );
  });

  void it('dry-run reports counts only and deletes nothing', async () => {
    const { service, store } = harness();
    store.dryRunRows = 42;
    const report = await service.dryRun(context(TENANT_A), {
      dataClass: 'messages',
      retainDays: 90,
    });
    assert.equal(report.wouldDelete, 42);
    assert.equal(report.cutoffAt, '2026-09-15T08:00:00.000Z');
  });

  void it('overview defaults to keep-forever and lists the inventory', async () => {
    const { service } = harness();
    const overview = await service.overview(context(TENANT_A));
    assert.ok(overview.inventory.length > 100);
    assert.ok(overview.retention.every((policy) => !policy.enabled));
    assert.ok(
      overview.inventory.some(
        (entry) => entry.table === 'crm.customers' && entry.category === 'pii',
      ),
    );
  });
});

void describe('consent', () => {
  void it('view shows source/timestamp; update records opt-out, never opt-in', async () => {
    const { service, commands } = harness();
    const before = await service.consent(context(TENANT_A), CUSTOMER);
    assert.equal(before.items[0]?.status, 'OPTED_IN');
    assert.equal(before.items[0]?.source, 'provider');
    await service.updateConsent(context(TENANT_A), IDEM, CUSTOMER, {
      channel: 'WHATSAPP',
      status: 'OPTED_OUT',
      source: 'customer request',
      reason: 'asked to stop',
    });
    assert.equal(commands.at(-1)?.risk, 'MEDIUM');
    const after = await service.consent(context(TENANT_A), CUSTOMER);
    assert.equal(after.items[0]?.status, 'OPTED_OUT');
    assert.equal(after.items[0]?.source, 'customer request');
    await assert.rejects(
      () =>
        service.updateConsent(context(TENANT_A), 'optin-key', CUSTOMER, {
          channel: 'WHATSAPP',
          status: 'OPTED_IN',
          source: 'staff',
        }),
      /only come from the customer/u,
    );
  });

  void it('permissions are enforced per action', async () => {
    const { service } = harness();
    await assert.rejects(() => service.overview(context(TENANT_A, [])), /permission/u);
    await assert.rejects(
      () => service.createExport(context(TENANT_A, ['governance.read']), IDEM, CUSTOMER, APPROVAL),
      /permission/u,
    );
  });
});
