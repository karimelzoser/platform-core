import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BillingError, invoiceNumber, type PlanDefinition } from '@platform/billing';
import type {
  CommandDefinition,
  CommandExecutor,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase, PlatformTransaction } from '@platform/database';
import {
  BillingQuotaService,
  BillingService,
  type BillingStore,
  type InvoiceRecord,
  type QuotaWarning,
  type SubscriptionRecord,
} from './billing.service.js';

const TENANT_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const TENANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const NOW = new Date('2026-12-14T08:00:00.000Z');
const ALL_PERMISSIONS = ['billing.read', 'billing.manage'];

function context(tenantId: string, permissions: readonly string[] = ALL_PERMISSIONS) {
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

/**
 * Tenant-keyed fixture store. It mirrors the SQL store's contract
 * (tenant predicate on every read/write, per-tenant invoice sequence,
 * outbox dedupe on quota warnings) so the service logic is proven
 * without a database; SQL-level RLS proof is owed to CI.
 */
class FixtureStore implements BillingStore {
  public readonly subscriptions = new Map<string, SubscriptionRecord>();
  public readonly usage = new Map<string, Record<string, number>>();
  public readonly invoices = new Map<string, InvoiceRecord & { tenantId: string }>();
  public readonly warnings: (QuotaWarning & { tenantId: string })[] = [];
  private readonly sequences = new Map<string, number>();
  private readonly warningKeys = new Set<string>();

  public subscription(ctx: TenantRequestContext): Promise<SubscriptionRecord | null> {
    return Promise.resolve(this.subscriptions.get(ctx.tenantId) ?? null);
  }

  public subscriptionIn(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
  ): Promise<SubscriptionRecord | null> {
    return this.subscription(ctx);
  }

  public usageByMeter(ctx: TenantRequestContext): Promise<Record<string, number>> {
    return Promise.resolve({ ...(this.usage.get(ctx.tenantId) ?? {}) });
  }

  public usageByMeterIn(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
  ): Promise<Record<string, number>> {
    return this.usageByMeter(ctx);
  }

  public listInvoices(ctx: TenantRequestContext, limit: number, offset: number) {
    const items = [...this.invoices.values()]
      .filter((invoice) => invoice.tenantId === ctx.tenantId)
      .map((invoice) => {
        const { lines, tenantId, ...summary } = invoice;
        void lines;
        void tenantId;
        return summary;
      });
    return Promise.resolve({
      items: items.slice(offset, offset + limit),
      total: items.length,
    });
  }

  public invoiceById(ctx: TenantRequestContext, invoiceId: string): Promise<InvoiceRecord | null> {
    const invoice = this.invoices.get(invoiceId);
    if (!invoice || invoice.tenantId !== ctx.tenantId) return Promise.resolve(null);
    const { tenantId, ...record } = invoice;
    void tenantId;
    return Promise.resolve(record);
  }

  public invoiceIn(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
    invoiceId: string,
  ): Promise<InvoiceRecord | null> {
    return this.invoiceById(ctx, invoiceId);
  }

  public upsertSubscription(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
    subscription: Omit<SubscriptionRecord, 'implicit'>,
  ): Promise<SubscriptionRecord> {
    const saved: SubscriptionRecord = {
      ...subscription,
      id: subscription.id ?? `sub-${ctx.tenantId}`,
      implicit: false,
    };
    this.subscriptions.set(ctx.tenantId, saved);
    return Promise.resolve(saved);
  }

  public liveInvoiceIdForPeriodIn(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<string | null> {
    for (const invoice of this.invoices.values())
      if (
        invoice.tenantId === ctx.tenantId &&
        invoice.status !== 'void' &&
        invoice.periodStart === periodStart.toISOString() &&
        invoice.periodEnd === periodEnd.toISOString()
      )
        return Promise.resolve(invoice.id);
    return Promise.resolve(null);
  }

  public createInvoice(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
    input: {
      id: string;
      subscriptionId: string;
      plan: PlanDefinition;
      periodStart: Date;
      periodEnd: Date;
      draft: {
        currency: string;
        lines: readonly InvoiceRecord['lines'][number][];
        totalMinor: number;
      };
    },
  ): Promise<InvoiceRecord> {
    const next = (this.sequences.get(ctx.tenantId) ?? 0) + 1;
    this.sequences.set(ctx.tenantId, next);
    const invoice: InvoiceRecord & { tenantId: string } = {
      id: input.id,
      tenantId: ctx.tenantId,
      invoiceNumber: invoiceNumber(next),
      status: 'draft',
      planKey: input.plan.key,
      currency: input.draft.currency,
      periodStart: input.periodStart.toISOString(),
      periodEnd: input.periodEnd.toISOString(),
      totalMinor: input.draft.totalMinor,
      issuedAt: null,
      paidAt: null,
      voidedAt: null,
      paymentReference: null,
      createdAt: NOW.toISOString(),
      lines: input.draft.lines.map((line) => ({ ...line })),
    };
    this.invoices.set(invoice.id, invoice);
    const { tenantId, ...record } = invoice;
    void tenantId;
    return Promise.resolve(record);
  }

  public updateInvoiceStatus(
    _transaction: PlatformTransaction,
    ctx: TenantRequestContext,
    invoiceId: string,
    status: InvoiceRecord['status'],
    paymentReference: string | null,
  ): Promise<InvoiceRecord> {
    const invoice = this.invoices.get(invoiceId);
    if (!invoice || invoice.tenantId !== ctx.tenantId)
      return Promise.reject(new BillingError('invoice_not_found', 'Invoice was not found'));
    invoice.status = status;
    if (status === 'issued') invoice.issuedAt = NOW.toISOString();
    if (status === 'paid') invoice.paidAt = NOW.toISOString();
    if (status === 'void') invoice.voidedAt = NOW.toISOString();
    if (paymentReference) invoice.paymentReference = paymentReference;
    const { tenantId, ...record } = invoice;
    void tenantId;
    return Promise.resolve(record);
  }

  public recordQuotaWarnings(
    ctx: TenantRequestContext,
    warnings: readonly QuotaWarning[],
  ): Promise<void> {
    for (const warning of warnings) {
      // Mirror the outbox (tenant_id, dedupe_key) unique index.
      const key = `${ctx.tenantId}:${warning.meterKey}:${warning.periodStart}:${String(warning.threshold)}`;
      if (this.warningKeys.has(key)) continue;
      this.warningKeys.add(key);
      this.warnings.push({ ...warning, tenantId: ctx.tenantId });
    }
    return Promise.resolve();
  }
}

interface RecordedCommand {
  action: string;
  permission: string;
  risk: string;
}

/** Mirrors CommandExecutor: HIGH parks without approval; idempotent replay. */
function fakeExecutor(commands: RecordedCommand[]): CommandExecutor {
  const completed = new Map<string, CommandResult<Record<string, unknown>>>();
  return {
    execute: async (
      definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>,
      request: { idempotencyKey: string; approvalId?: string },
    ): Promise<CommandResult<Record<string, unknown>>> => {
      commands.push({
        action: definition.action,
        permission: definition.permission,
        risk: definition.risk,
      });
      const replayKey = `${definition.action}:${request.idempotencyKey}`;
      const replay = completed.get(replayKey);
      if (replay) return { ...replay, replayed: true };
      if (definition.risk === 'HIGH' && !request.approvalId)
        throw new Error(`approval_required:${definition.action}`);
      const result = await definition.execute({} as PlatformTransaction);
      const outcome = { result, status: 200, replayed: false };
      completed.set(replayKey, outcome);
      return outcome;
    },
  } as unknown as CommandExecutor;
}

function harness() {
  const store = new FixtureStore();
  const commands: RecordedCommand[] = [];
  const executor = fakeExecutor(commands);
  const service = new BillingService({} as PlatformDatabase, executor, store, () => NOW);
  const quota = new BillingQuotaService({} as PlatformDatabase, store, () => NOW);
  return { store, commands, service, quota };
}

void describe('overview and implicit trial', () => {
  void it('a tenant with no subscription row is on the implicit starter trial', async () => {
    const { service, store } = harness();
    store.usage.set(TENANT_A, { 'ai.operator.run': 160, 'knowledge.search': 12 });
    const overview = await service.overview(context(TENANT_A));
    assert.equal(overview.subscription.implicit, true);
    assert.equal(overview.subscription.status, 'trial');
    assert.equal(overview.subscription.planKey, 'starter');
    assert.equal(overview.subscription.periodStart, '2026-12-01T00:00:00.000Z');
    const operator = overview.usage.find((entry) => entry.meterKey === 'ai.operator.run');
    assert.ok(operator);
    assert.equal(operator.usedQuantity, 160);
    assert.equal(operator.percentUsed, 80);
    assert.deepEqual(overview.otherUsage, [{ meterKey: 'knowledge.search', quantity: 12 }]);
    assert.match(overview.paymentCollection, /No payment provider/);
  });

  void it('reads require billing.read', async () => {
    const { service } = harness();
    await assert.rejects(
      () => service.overview(context(TENANT_A, [])),
      (error: unknown) => error instanceof BillingError && error.code === 'permission_denied',
    );
  });
});

void describe('quota enforcement', () => {
  void it('hard-stops starter operator runs at the included quantity with a plain message', async () => {
    const { quota, store } = harness();
    store.usage.set(TENANT_A, { 'ai.operator.run': 200 });
    await assert.rejects(
      () => quota.check(context(TENANT_A), 'ai.operator.run', 1),
      (error: unknown) =>
        error instanceof BillingError &&
        error.code === 'quota_exceeded' &&
        /Upgrade the plan in Billing/.test(error.message),
    );
  });

  void it('allows overage where the plan permits it', async () => {
    const { quota, store } = harness();
    store.usage.set(TENANT_A, { 'ai.tool.call': 1500 });
    const decision = await quota.check(context(TENANT_A), 'ai.tool.call', 1);
    assert.equal(decision.allowed, true);
    assert.equal(decision.state, 'overage');
    assert.equal(decision.overageQuantity, 501);
  });

  void it('records 80% and 100% warnings once per period (deduped)', async () => {
    const { quota, store } = harness();
    store.usage.set(TENANT_A, { 'ai.tool.call': 799 });
    await quota.check(context(TENANT_A), 'ai.tool.call', 1); // crosses 80%
    store.usage.set(TENANT_A, { 'ai.tool.call': 999 });
    await quota.check(context(TENANT_A), 'ai.tool.call', 1); // crosses 100%
    await quota.check(context(TENANT_A), 'ai.tool.call', 1); // no new crossing
    assert.deepEqual(
      store.warnings.map((warning) => warning.threshold),
      [80, 100],
    );
  });

  void it('a cancelled subscription blocks metered work with a typed error', async () => {
    const { quota, store } = harness();
    store.subscriptions.set(TENANT_A, {
      id: 'sub-1',
      planKey: 'growth',
      planVersion: 1,
      catalogVersion: 1,
      status: 'cancelled',
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      trialEndsAt: null,
      cancelledAt: NOW.toISOString(),
      implicit: false,
    });
    await assert.rejects(
      () => quota.check(context(TENANT_A), 'ai.tool.call', 1),
      (error: unknown) => error instanceof BillingError && error.code === 'subscription_cancelled',
    );
  });

  void it('meters outside the plan catalog are always allowed', async () => {
    const { quota } = harness();
    const decision = await quota.check(context(TENANT_A), 'knowledge.search', 1);
    assert.equal(decision.allowed, true);
    assert.equal(decision.includedQuantity, null);
  });

  void it('tenant isolation: one tenant usage never counts against another', async () => {
    const { quota, store } = harness();
    store.usage.set(TENANT_A, { 'ai.operator.run': 200 });
    const decision = await quota.check(context(TENANT_B), 'ai.operator.run', 1);
    assert.equal(decision.allowed, true);
    assert.equal(decision.usedQuantity, 0);
  });
});

void describe('plan change and subscription status', () => {
  void it('plan change is a HIGH billing.manage command that parks without approval', async () => {
    const { service, commands, store } = harness();
    await assert.rejects(
      () => service.changePlan(context(TENANT_A), 'plan-change-key-00001', { planKey: 'growth' }),
      /approval_required:billing\.plan\.change/,
    );
    assert.deepEqual(commands[0], {
      action: 'billing.plan.change',
      permission: 'billing.manage',
      risk: 'HIGH',
    });
    assert.equal(store.subscriptions.has(TENANT_A), false);

    const outcome = await service.changePlan(
      context(TENANT_A),
      'plan-change-key-00001',
      { planKey: 'growth' },
      'approval-1',
    );
    assert.equal(outcome.result.planKey, 'growth');
    assert.equal(outcome.result.status, 'active');
    assert.equal(outcome.result.fromPlanKey, 'starter');
    assert.equal(outcome.result.periodStart, NOW.toISOString());
    assert.equal(outcome.result.periodEnd, '2027-01-14T08:00:00.000Z');
  });

  void it('unknown plans are rejected before any command', async () => {
    const { service, commands } = harness();
    await assert.rejects(
      () => service.changePlan(context(TENANT_A), 'plan-change-key-00002', { planKey: 'nope' }),
      (error: unknown) => error instanceof BillingError && error.code === 'unknown_plan',
    );
    assert.equal(commands.length, 0);
  });

  void it('invalid status transitions are rejected; cancel then reactivate works', async () => {
    const { service } = harness();
    // Implicit trial cannot go past_due.
    await assert.rejects(
      () =>
        service.setSubscriptionStatus(
          context(TENANT_A),
          'status-key-0000000001',
          { status: 'past_due' },
          'approval-1',
        ),
      (error: unknown) => error instanceof BillingError && error.code === 'invalid_transition',
    );
    const cancelled = await service.setSubscriptionStatus(
      context(TENANT_A),
      'status-key-0000000002',
      { status: 'cancelled' },
      'approval-1',
    );
    assert.equal(cancelled.result.status, 'cancelled');
    assert.ok(cancelled.result.cancelledAt);
    const reactivated = await service.setSubscriptionStatus(
      context(TENANT_A),
      'status-key-0000000003',
      { status: 'active' },
      'approval-1',
    );
    assert.equal(reactivated.result.status, 'active');
    assert.equal(reactivated.result.cancelledAt, null);
  });
});

void describe('invoices', () => {
  void it('generates a draft from plan fee plus overage, numbered per tenant', async () => {
    const { service, store } = harness();
    await service.changePlan(
      context(TENANT_A),
      'plan-change-key-00003',
      { planKey: 'growth' },
      'approval-1',
    );
    store.usage.set(TENANT_A, {
      'ai.operator.run': 1100, // 100 over x 4 minor
      'campaigns.recipient.queued': 10000, // exactly included
    });
    const outcome = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000001', {});
    assert.equal(outcome.result.invoiceNumber, 'INV-000001');
    assert.equal(outcome.result.status, 'draft');
    assert.equal(outcome.result.totalMinor, 14900 + 400);
    assert.equal(outcome.result.currency, 'USD');

    // Same period again: typed conflict, never a second live invoice.
    await assert.rejects(
      () => service.generateInvoice(context(TENANT_A), 'invoice-key-00000002', {}),
      (error: unknown) => error instanceof BillingError && error.code === 'invoice_exists',
    );

    // Idempotent replay of the first generate returns the same invoice.
    const replay = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000001', {});
    assert.equal(replay.replayed, true);
    assert.equal(replay.result.invoiceNumber, 'INV-000001');
    assert.equal(store.invoices.size, 1);
  });

  void it('trial invoice waives the fee and materialises the subscription', async () => {
    const { service, store } = harness();
    store.usage.set(TENANT_A, { 'ai.tool.call': 1200 });
    const outcome = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000003', {});
    assert.equal(outcome.result.totalMinor, 200);
    assert.equal(store.subscriptions.get(TENANT_A)?.status, 'trial');
  });

  void it('issue and mark-paid are HIGH and follow the state machine', async () => {
    const { service, commands } = harness();
    const generated = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000004', {});
    const invoiceId = generated.result.id as string;

    // Draft cannot jump straight to paid.
    await assert.rejects(
      () => service.markInvoicePaid(context(TENANT_A), 'paid-key-00000000001', invoiceId, {}, 'a1'),
      (error: unknown) => error instanceof BillingError && error.code === 'invalid_transition',
    );
    // Issue parks without approval.
    await assert.rejects(
      () => service.issueInvoice(context(TENANT_A), 'issue-key-0000000001', invoiceId),
      /approval_required:billing\.invoice\.issue/,
    );
    const issued = await service.issueInvoice(
      context(TENANT_A),
      'issue-key-0000000001',
      invoiceId,
      'approval-1',
    );
    assert.equal(issued.result.status, 'issued');
    assert.ok(issued.result.issuedAt);

    const paid = await service.markInvoicePaid(
      context(TENANT_A),
      'paid-key-00000000002',
      invoiceId,
      { paymentReference: 'bank-transfer-42' },
      'approval-1',
    );
    assert.equal(paid.result.status, 'paid');
    assert.equal(paid.result.paymentReference, 'bank-transfer-42');
    assert.ok(commands.every((command) => command.permission === 'billing.manage'));
    assert.equal(commands.filter((command) => command.risk === 'HIGH').length >= 2, true);

    // Paid is terminal.
    await assert.rejects(
      () => service.voidInvoice(context(TENANT_A), 'void-key-00000000001', invoiceId, 'a1'),
      (error: unknown) => error instanceof BillingError && error.code === 'invalid_transition',
    );
  });

  void it('voiding frees the period for a corrected invoice with the next number', async () => {
    const { service } = harness();
    const first = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000005', {});
    await service.voidInvoice(
      context(TENANT_A),
      'void-key-00000000002',
      first.result.id as string,
      'approval-1',
    );
    const second = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000006', {});
    assert.equal(second.result.invoiceNumber, 'INV-000002');
    assert.equal(second.result.status, 'draft');
  });

  void it('tenant isolation: invoices are invisible across tenants', async () => {
    const { service } = harness();
    const generated = await service.generateInvoice(context(TENANT_A), 'invoice-key-00000007', {});
    const invoiceId = generated.result.id as string;
    await assert.rejects(
      () => service.getInvoice(context(TENANT_B), invoiceId),
      (error: unknown) => error instanceof BillingError && error.code === 'invoice_not_found',
    );
    const listB = await service.listInvoices(context(TENANT_B), { limit: 50, offset: 0 });
    assert.equal(listB.total, 0);
    const listA = await service.listInvoices(context(TENANT_A), { limit: 50, offset: 0 });
    assert.equal(listA.total, 1);
  });

  void it('explicit periods are validated', async () => {
    const { service } = harness();
    await assert.rejects(
      () =>
        service.generateInvoice(context(TENANT_A), 'invoice-key-00000008', {
          periodStart: '2026-12-01T00:00:00.000Z',
        }),
      (error: unknown) => error instanceof BillingError && error.code === 'invalid_input',
    );
    await assert.rejects(
      () =>
        service.generateInvoice(context(TENANT_A), 'invoice-key-00000009', {
          periodStart: '2026-01-01T00:00:00.000Z',
          periodEnd: '2026-12-01T00:00:00.000Z',
        }),
      (error: unknown) => error instanceof BillingError && error.code === 'invalid_input',
    );
  });
});
