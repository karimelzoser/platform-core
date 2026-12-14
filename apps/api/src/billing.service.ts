import { randomUUID } from 'node:crypto';
import {
  BillingError,
  DEFAULT_TRIAL_PLAN_KEY,
  PLAN_CATALOG,
  PLAN_CATALOG_VERSION,
  addMonths,
  assertInvoiceTransition,
  assertSubscriptionTransition,
  buildInvoiceDraft,
  calendarMonthPeriod,
  evaluateQuota,
  invoiceNumber,
  planQuota,
  quotaExceededMessage,
  quotaWarningDedupeKey,
  resolvePlan,
  rollPeriodForward,
  type InvoiceDraft,
  type InvoiceStatus,
  type PlanDefinition,
  type QuotaDecision,
  type SubscriptionStatus,
} from '@platform/billing';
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

/**
 * Billing / Metering (workstream 14, first increment).
 *
 * Plans and entitlements are the versioned code catalog in
 * @platform/billing; tenant subscription state, invoices and invoice
 * lines are tenant rows (migration 0059, FORCE RLS). A tenant with no
 * subscription row is on the implicit trial (starter plan, calendar
 * month) until the first billing command creates the row — existing
 * tenants are never hard-stopped by a missing row.
 *
 * Every write is a canonical command (RBAC/OPA/idempotency/audit/outbox
 * through CommandExecutor): plan change, subscription status change and
 * invoice issue/void/mark-paid are billing.manage / HIGH and park for
 * second-person approval; invoice generation (a draft) is MEDIUM.
 * Reads require billing.read.
 *
 * Quota enforcement is the shared BillingQuotaService below, called at
 * the AI tool, AI operator and campaign-launch entry points. It reads
 * the canonical usage ledger for the current period, records 80%/100%
 * warnings as deduped outbox events, and hard-stops with a typed
 * BillingError where the plan says hard_stop — never a silent drop.
 *
 * No payment provider is integrated: marking an invoice paid records a
 * manual confirmation with an optional external reference. Nothing here
 * charges anyone.
 */

const READ = 'billing.read';
const MANAGE = 'billing.manage';

export interface SubscriptionRecord {
  id: string | null;
  planKey: string;
  planVersion: number;
  catalogVersion: number;
  status: SubscriptionStatus;
  periodStart: string;
  periodEnd: string;
  trialEndsAt: string | null;
  cancelledAt: string | null;
  /** True when derived (no stored row yet): implicit trial. */
  implicit: boolean;
}

export interface InvoiceLineRecord {
  kind: 'plan_fee' | 'overage';
  meterKey: string | null;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  amountMinor: number;
  currency: string;
}

export interface InvoiceSummary {
  id: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  planKey: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  totalMinor: number;
  issuedAt: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  paymentReference: string | null;
  createdAt: string;
}

export interface InvoiceRecord extends InvoiceSummary {
  lines: InvoiceLineRecord[];
}

/** Storage port so unit tests can fake persistence without a database. */
export interface BillingStore {
  subscription(context: TenantRequestContext): Promise<SubscriptionRecord | null>;
  subscriptionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
  ): Promise<SubscriptionRecord | null>;
  usageByMeter(
    context: TenantRequestContext,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>>;
  usageByMeterIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>>;
  listInvoices(
    context: TenantRequestContext,
    limit: number,
    offset: number,
  ): Promise<{ items: InvoiceSummary[]; total: number }>;
  invoiceById(context: TenantRequestContext, invoiceId: string): Promise<InvoiceRecord | null>;
  upsertSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscription: Omit<SubscriptionRecord, 'implicit'>,
  ): Promise<SubscriptionRecord>;
  liveInvoiceIdForPeriodIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<string | null>;
  createInvoice(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      id: string;
      subscriptionId: string;
      plan: PlanDefinition;
      periodStart: Date;
      periodEnd: Date;
      draft: InvoiceDraft;
    },
  ): Promise<InvoiceRecord>;
  invoiceIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    invoiceId: string,
  ): Promise<InvoiceRecord | null>;
  updateInvoiceStatus(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    invoiceId: string,
    status: InvoiceStatus,
    paymentReference: string | null,
  ): Promise<InvoiceRecord>;
  recordQuotaWarnings(
    context: TenantRequestContext,
    warnings: readonly QuotaWarning[],
  ): Promise<void>;
}

export interface QuotaWarning {
  meterKey: string;
  threshold: number;
  percentUsed: number;
  usedQuantity: number;
  includedQuantity: number;
  planKey: string;
  periodStart: string;
  periodEnd: string;
}

/**
 * The one quota gate metered entry points call before doing the work.
 * Resolves allowed (within quota, or overage the plan permits) and
 * throws a typed BillingError on a hard stop or a cancelled
 * subscription, with a plain message the caller can show as-is.
 */
export interface QuotaChecker {
  check(context: TenantRequestContext, meterKey: string, quantity: number): Promise<QuotaDecision>;
}

function implicitTrial(now: Date): SubscriptionRecord {
  const plan = resolvePlan(DEFAULT_TRIAL_PLAN_KEY);
  const period = calendarMonthPeriod(now);
  return {
    id: null,
    planKey: plan.key,
    planVersion: plan.version,
    catalogVersion: PLAN_CATALOG_VERSION,
    status: 'trial',
    periodStart: period.start.toISOString(),
    periodEnd: period.end.toISOString(),
    trialEndsAt: period.end.toISOString(),
    cancelledAt: null,
    implicit: true,
  };
}

/** Stored row with its period rolled forward to contain `now`, or the implicit trial. */
function effectiveSubscription(stored: SubscriptionRecord | null, now: Date): SubscriptionRecord {
  if (!stored) return implicitTrial(now);
  if (stored.status === 'cancelled') return stored;
  const plan = resolvePlan(stored.planKey);
  const rolled = rollPeriodForward(
    new Date(stored.periodStart),
    new Date(stored.periodEnd),
    plan.periodMonths,
    now,
  );
  return {
    ...stored,
    periodStart: rolled.start.toISOString(),
    periodEnd: rolled.end.toISOString(),
  };
}

export class BillingQuotaService implements QuotaChecker {
  private readonly store: BillingStore;

  public constructor(
    database: PlatformDatabase,
    store?: BillingStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.store = store ?? new SqlBillingStore(database);
  }

  public async check(
    context: TenantRequestContext,
    meterKey: string,
    quantity: number,
  ): Promise<QuotaDecision> {
    const subscription = effectiveSubscription(await this.store.subscription(context), this.now());
    if (subscription.status === 'cancelled')
      throw new BillingError(
        'subscription_cancelled',
        'Your subscription is cancelled. Choose a plan in Billing to continue.',
      );
    const plan = resolvePlan(subscription.planKey);
    const meterQuota = planQuota(plan, meterKey);
    if (!meterQuota) {
      // Not a commercially metered action on this plan: always allowed.
      return {
        meterKey,
        allowed: true,
        state: 'within',
        usedQuantity: 0,
        requestedQuantity: quantity,
        projectedQuantity: quantity,
        includedQuantity: null,
        overageQuantity: 0,
        percentUsed: null,
        policy: 'allow_overage',
        warningsCrossed: [],
      };
    }
    const periodStart = new Date(subscription.periodStart);
    const periodEnd = new Date(subscription.periodEnd);
    const usage = await this.store.usageByMeter(context, periodStart, periodEnd);
    const decision = evaluateQuota(meterQuota, usage[meterKey] ?? 0, quantity);
    if (decision.warningsCrossed.length > 0) {
      // Recorded before any hard-stop throw, in its own transaction, so
      // the warning survives the refusal it announces. The outbox dedupe
      // key keeps one warning per meter/period/threshold.
      await this.store.recordQuotaWarnings(
        context,
        decision.warningsCrossed.map((threshold) => ({
          meterKey,
          threshold,
          percentUsed: decision.percentUsed ?? threshold,
          usedQuantity: decision.projectedQuantity,
          includedQuantity: decision.includedQuantity ?? 0,
          planKey: plan.key,
          periodStart: subscription.periodStart,
          periodEnd: subscription.periodEnd,
        })),
      );
    }
    if (!decision.allowed)
      throw new BillingError('quota_exceeded', quotaExceededMessage(plan, decision));
    return decision;
  }
}

export class BillingService {
  private readonly store: BillingStore;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    store?: BillingStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.store = store ?? new SqlBillingStore(database);
  }

  public async overview(context: TenantRequestContext) {
    this.require(context, READ);
    const subscription = effectiveSubscription(await this.store.subscription(context), this.now());
    const plan = resolvePlan(subscription.planKey);
    const usage = await this.store.usageByMeter(
      context,
      new Date(subscription.periodStart),
      new Date(subscription.periodEnd),
    );
    return {
      subscription,
      plan: serializePlan(plan),
      plans: PLAN_CATALOG.map(serializePlan),
      catalogVersion: PLAN_CATALOG_VERSION,
      usage: plan.quotas.map((meterQuota) => {
        const used = usage[meterQuota.meterKey] ?? 0;
        const decision = evaluateQuota(meterQuota, used, 1);
        return {
          meterKey: meterQuota.meterKey,
          unit: meterQuota.unit,
          labelEn: meterQuota.labelEn,
          labelAr: meterQuota.labelAr,
          usedQuantity: used,
          includedQuantity: meterQuota.includedQuantity,
          overageQuantity: Math.max(0, used - (meterQuota.includedQuantity ?? used)),
          overagePriceMinor: meterQuota.overagePriceMinor,
          policy: meterQuota.policy,
          percentUsed:
            meterQuota.includedQuantity === null || meterQuota.includedQuantity === 0
              ? null
              : (used / meterQuota.includedQuantity) * 100,
          state:
            decision.state === 'blocked' && used >= (meterQuota.includedQuantity ?? 0)
              ? 'blocked'
              : used > (meterQuota.includedQuantity ?? Number.POSITIVE_INFINITY)
                ? 'overage'
                : 'within',
        };
      }),
      otherUsage: Object.entries(usage)
        .filter(([meterKey]) => !planQuota(plan, meterKey))
        .map(([meterKey, quantity]) => ({ meterKey, quantity })),
      paymentCollection:
        'No payment provider is connected yet. Invoices are records; marking one paid confirms payment received outside the platform.',
    };
  }

  public async listInvoices(
    context: TenantRequestContext,
    pagination: { limit: number; offset: number },
  ) {
    this.require(context, READ);
    const { items, total } = await this.store.listInvoices(
      context,
      pagination.limit,
      pagination.offset,
    );
    return { items, total, limit: pagination.limit, offset: pagination.offset };
  }

  public async getInvoice(context: TenantRequestContext, invoiceId: string) {
    this.require(context, READ);
    const invoice = await this.store.invoiceById(context, invoiceId);
    if (!invoice) throw new BillingError('invoice_not_found', 'Invoice was not found');
    return invoice;
  }

  /**
   * Plan change is HIGH and parks for second-person approval. Applying
   * it starts a fresh period today (no proration in this increment),
   * activates a trial/cancelled subscription, and keeps past_due as-is.
   */
  public async changePlan(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { planKey: string },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, MANAGE);
    const plan = resolvePlan(input.planKey);
    return this.commands.execute(
      {
        action: 'billing.plan.change',
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'billing.subscription', id: context.tenantId }),
        event: {
          type: 'billing.plan.changed',
          data: (_input, result) => result,
          dedupeKey: () => `billing.plan.changed:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const current = effectiveSubscription(
            await this.store.subscriptionIn(transaction, context),
            this.now(),
          );
          const status: SubscriptionStatus = current.status === 'past_due' ? 'past_due' : 'active';
          assertSubscriptionTransition(current.status, status);
          const start = this.now();
          const saved = await this.store.upsertSubscription(transaction, context, {
            id: current.id,
            planKey: plan.key,
            planVersion: plan.version,
            catalogVersion: PLAN_CATALOG_VERSION,
            status,
            periodStart: start.toISOString(),
            periodEnd: addMonths(start, plan.periodMonths).toISOString(),
            trialEndsAt: null,
            cancelledAt: null,
          });
          return { ...saved, fromPlanKey: current.planKey };
        },
      },
      {
        context,
        input: { planKey: plan.key },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /** Cancel / mark past due / reactivate. HIGH, parks for approval. */
  public async setSubscriptionStatus(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { status: string },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, MANAGE);
    if (!['active', 'past_due', 'cancelled'].includes(input.status))
      throw new BillingError('invalid_input', 'Status must be active, past_due or cancelled');
    const target = input.status as SubscriptionStatus;
    const current = effectiveSubscription(await this.store.subscription(context), this.now());
    assertSubscriptionTransition(current.status, target);
    return this.commands.execute(
      {
        action: 'billing.subscription.status',
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'billing.subscription', id: context.tenantId }),
        event: {
          type: 'billing.subscription.status_changed',
          data: (_input, result) => result,
          dedupeKey: () => `billing.subscription.status_changed:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const stored = effectiveSubscription(
            await this.store.subscriptionIn(transaction, context),
            this.now(),
          );
          assertSubscriptionTransition(stored.status, target);
          const saved = await this.store.upsertSubscription(transaction, context, {
            id: stored.id,
            planKey: stored.planKey,
            planVersion: stored.planVersion,
            catalogVersion: stored.catalogVersion,
            status: target,
            periodStart: stored.periodStart,
            periodEnd: stored.periodEnd,
            trialEndsAt: target === 'active' ? null : stored.trialEndsAt,
            cancelledAt: target === 'cancelled' ? this.now().toISOString() : null,
          });
          return { ...saved, fromStatus: stored.status };
        },
      },
      {
        context,
        input: { status: target },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Generates a draft invoice for a period (default: the current
   * period) from the plan fee plus metered overage read from the usage
   * ledger. MEDIUM: a draft charges nobody; issuing it is HIGH.
   */
  public async generateInvoice(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { periodStart?: string | undefined; periodEnd?: string | undefined },
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, MANAGE);
    const requested = parsePeriodInput(input);
    const invoiceId = randomUUID();
    return this.commands.execute(
      {
        action: 'billing.invoice.generate',
        permission: MANAGE,
        risk: 'MEDIUM',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'billing.invoice', id: invoiceId }),
        event: {
          type: 'billing.invoice.generated',
          data: (_input, result) => ({
            invoiceId: result.id,
            invoiceNumber: result.invoiceNumber,
            totalMinor: result.totalMinor,
            currency: result.currency,
            periodStart: result.periodStart,
            periodEnd: result.periodEnd,
          }),
          dedupeKey: () => `billing.invoice.generated:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const current = effectiveSubscription(
            await this.store.subscriptionIn(transaction, context),
            this.now(),
          );
          // The invoice FK needs a stored subscription; materialise the
          // implicit trial exactly as derived.
          const subscription = current.implicit
            ? await this.store.upsertSubscription(transaction, context, {
                id: null,
                planKey: current.planKey,
                planVersion: current.planVersion,
                catalogVersion: current.catalogVersion,
                status: current.status,
                periodStart: current.periodStart,
                periodEnd: current.periodEnd,
                trialEndsAt: current.trialEndsAt,
                cancelledAt: null,
              })
            : current;
          const periodStart = requested?.start ?? new Date(subscription.periodStart);
          const periodEnd = requested?.end ?? new Date(subscription.periodEnd);
          const existing = await this.store.liveInvoiceIdForPeriodIn(
            transaction,
            context,
            periodStart,
            periodEnd,
          );
          if (existing)
            throw new BillingError(
              'invoice_exists',
              'An invoice already exists for this period. Void it before generating another.',
            );
          const plan = resolvePlan(subscription.planKey);
          const usage = await this.store.usageByMeterIn(
            transaction,
            context,
            periodStart,
            periodEnd,
          );
          const draft = buildInvoiceDraft({
            plan,
            subscriptionStatus: subscription.status,
            usageByMeter: usage,
          });
          try {
            const invoice = await this.store.createInvoice(transaction, context, {
              id: invoiceId,
              subscriptionId: subscription.id as string,
              plan,
              periodStart,
              periodEnd,
              draft,
            });
            return { ...invoice };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes('billing_invoices_one_live_per_period_idx')
            )
              throw new BillingError(
                'invoice_exists',
                'An invoice already exists for this period. Void it before generating another.',
              );
            throw error;
          }
        },
      },
      {
        context,
        input: {
          periodStart: requested?.start.toISOString() ?? null,
          periodEnd: requested?.end.toISOString() ?? null,
        },
        idempotencyKey,
      },
    );
  }

  public async issueInvoice(
    context: TenantRequestContext,
    idempotencyKey: string,
    invoiceId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    return this.invoiceTransition(context, idempotencyKey, invoiceId, 'issued', null, approvalId);
  }

  public async voidInvoice(
    context: TenantRequestContext,
    idempotencyKey: string,
    invoiceId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    return this.invoiceTransition(context, idempotencyKey, invoiceId, 'void', null, approvalId);
  }

  /** Records payment received outside the platform; never a charge. */
  public async markInvoicePaid(
    context: TenantRequestContext,
    idempotencyKey: string,
    invoiceId: string,
    input: { paymentReference?: string | undefined },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const reference = input.paymentReference?.trim() || null;
    if (reference && reference.length > 200)
      throw new BillingError('invalid_input', 'Payment reference must be at most 200 characters');
    return this.invoiceTransition(
      context,
      idempotencyKey,
      invoiceId,
      'paid',
      reference,
      approvalId,
    );
  }

  private async invoiceTransition(
    context: TenantRequestContext,
    idempotencyKey: string,
    invoiceId: string,
    target: InvoiceStatus,
    paymentReference: string | null,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, MANAGE);
    const existing = await this.store.invoiceById(context, invoiceId);
    if (!existing) throw new BillingError('invoice_not_found', 'Invoice was not found');
    assertInvoiceTransition(existing.status, target);
    const action =
      target === 'issued'
        ? 'billing.invoice.issue'
        : target === 'void'
          ? 'billing.invoice.void'
          : 'billing.invoice.mark_paid';
    return this.commands.execute(
      {
        action,
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'billing.invoice', id: invoiceId }),
        event: {
          type: `billing.invoice.${target}`,
          data: (_input, result) => ({
            invoiceId: result.id,
            invoiceNumber: result.invoiceNumber,
            status: result.status,
            totalMinor: result.totalMinor,
            currency: result.currency,
          }),
          dedupeKey: () => `${action}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const current = await this.store.invoiceIn(transaction, context, invoiceId);
          if (!current) throw new BillingError('invoice_not_found', 'Invoice was not found');
          assertInvoiceTransition(current.status, target);
          const saved = await this.store.updateInvoiceStatus(
            transaction,
            context,
            invoiceId,
            target,
            paymentReference,
          );
          return { ...saved, fromStatus: current.status };
        },
      },
      {
        context,
        input: { invoiceId, status: target, paymentReference },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new BillingError('permission_denied', `${permission} permission is required`);
  }
}

function serializePlan(plan: PlanDefinition) {
  return {
    key: plan.key,
    version: plan.version,
    nameEn: plan.nameEn,
    nameAr: plan.nameAr,
    priceMinor: plan.priceMinor,
    currency: plan.currency,
    periodMonths: plan.periodMonths,
    features: { ...plan.features },
    quotas: plan.quotas.map((entry) => ({ ...entry })),
  };
}

function parsePeriodInput(input: {
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
}): { start: Date; end: Date } | null {
  if (!input.periodStart && !input.periodEnd) return null;
  if (!input.periodStart || !input.periodEnd)
    throw new BillingError('invalid_input', 'periodStart and periodEnd must be given together');
  const start = new Date(input.periodStart);
  const end = new Date(input.periodEnd);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start)
    throw new BillingError('invalid_input', 'Invoice period must be a valid start before end');
  if (end.getTime() - start.getTime() > 92 * 24 * 60 * 60 * 1000)
    throw new BillingError('invalid_input', 'Invoice period must be at most 92 days');
  return { start, end };
}

/* ------------------------------------------------------------------ */
/* SQL store                                                           */
/* ------------------------------------------------------------------ */

interface SubscriptionRow {
  id: string;
  plan_key: string;
  plan_version: number;
  catalog_version: number;
  status: SubscriptionStatus;
  period_start: string | Date;
  period_end: string | Date;
  trial_ends_at: string | Date | null;
  cancelled_at: string | Date | null;
}

interface InvoiceRow {
  id: string;
  invoice_number: string;
  status: InvoiceStatus;
  plan_key: string;
  currency: string;
  period_start: string | Date;
  period_end: string | Date;
  total_minor: string | number;
  issued_at: string | Date | null;
  paid_at: string | Date | null;
  voided_at: string | Date | null;
  payment_reference: string | null;
  created_at: string | Date;
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function subscriptionFromRow(row: SubscriptionRow): SubscriptionRecord {
  return {
    id: row.id,
    planKey: row.plan_key,
    planVersion: row.plan_version,
    catalogVersion: row.catalog_version,
    status: row.status,
    periodStart: iso(row.period_start) as string,
    periodEnd: iso(row.period_end) as string,
    trialEndsAt: iso(row.trial_ends_at),
    cancelledAt: iso(row.cancelled_at),
    implicit: false,
  };
}

function invoiceSummaryFromRow(row: InvoiceRow): InvoiceSummary {
  return {
    id: row.id,
    invoiceNumber: row.invoice_number,
    status: row.status,
    planKey: row.plan_key,
    currency: row.currency,
    periodStart: iso(row.period_start) as string,
    periodEnd: iso(row.period_end) as string,
    totalMinor: Number(row.total_minor),
    issuedAt: iso(row.issued_at),
    paidAt: iso(row.paid_at),
    voidedAt: iso(row.voided_at),
    paymentReference: row.payment_reference,
    createdAt: iso(row.created_at) as string,
  };
}

const INVOICE_COLUMNS = `id, invoice_number, status, plan_key, currency,
  period_start, period_end, total_minor, issued_at, paid_at, voided_at,
  payment_reference, created_at`;

class SqlBillingStore implements BillingStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async subscription(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.subscriptionIn(transaction, context),
    );
  }

  public async subscriptionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
  ): Promise<SubscriptionRecord | null> {
    const result = await sql<SubscriptionRow>`
      select id, plan_key, plan_version, catalog_version, status,
             period_start, period_end, trial_ends_at, cancelled_at
      from billing.subscriptions
      where tenant_id = ${context.tenantId}::uuid`.execute(transaction);
    const row = result.rows[0];
    return row ? subscriptionFromRow(row) : null;
  }

  public async usageByMeter(context: TenantRequestContext, from: Date, to: Date) {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.usageByMeterIn(transaction, context, from, to),
    );
  }

  public async usageByMeterIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>> {
    const result = await sql<{ meter_key: string; quantity: string }>`
      select meter_key, coalesce(sum(quantity), 0)::text as quantity
      from platform.usage_records
      where tenant_id = ${context.tenantId}::uuid
        and occurred_at >= ${from.toISOString()}::timestamptz
        and occurred_at < ${to.toISOString()}::timestamptz
      group by meter_key`.execute(transaction);
    return Object.fromEntries(result.rows.map((row) => [row.meter_key, Number(row.quantity)]));
  }

  public async listInvoices(
    context: TenantRequestContext,
    limit: number,
    offset: number,
  ): Promise<{ items: InvoiceSummary[]; total: number }> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const items = await sql<InvoiceRow>`
        select ${sql.raw(INVOICE_COLUMNS)}
        from billing.invoices
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc
        limit ${limit} offset ${offset}`.execute(transaction);
      const count = await sql<{ total: string }>`
        select count(*)::text as total from billing.invoices
        where tenant_id = ${context.tenantId}::uuid`.execute(transaction);
      return {
        items: items.rows.map(invoiceSummaryFromRow),
        total: Number(count.rows[0]?.total ?? 0),
      };
    });
  }

  public async invoiceById(
    context: TenantRequestContext,
    invoiceId: string,
  ): Promise<InvoiceRecord | null> {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.invoiceIn(transaction, context, invoiceId),
    );
  }

  public async invoiceIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    invoiceId: string,
  ): Promise<InvoiceRecord | null> {
    const result = await sql<InvoiceRow>`
      select ${sql.raw(INVOICE_COLUMNS)}
      from billing.invoices
      where tenant_id = ${context.tenantId}::uuid and id = ${invoiceId}::uuid`.execute(transaction);
    const row = result.rows[0];
    if (!row) return null;
    const lines = await sql<{
      kind: 'plan_fee' | 'overage';
      meter_key: string | null;
      description: string;
      quantity: string;
      unit_price_minor: string | number;
      amount_minor: string | number;
      currency: string;
    }>`
      select kind, meter_key, description, quantity::text as quantity,
             unit_price_minor, amount_minor, currency
      from billing.invoice_lines
      where tenant_id = ${context.tenantId}::uuid and invoice_id = ${invoiceId}::uuid
      order by position`.execute(transaction);
    return {
      ...invoiceSummaryFromRow(row),
      lines: lines.rows.map((line) => ({
        kind: line.kind,
        meterKey: line.meter_key,
        description: line.description,
        quantity: Number(line.quantity),
        unitPriceMinor: Number(line.unit_price_minor),
        amountMinor: Number(line.amount_minor),
        currency: line.currency,
      })),
    };
  }

  public async upsertSubscription(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    subscription: Omit<SubscriptionRecord, 'implicit'>,
  ): Promise<SubscriptionRecord> {
    const result = await sql<SubscriptionRow>`
      insert into billing.subscriptions (
        id, tenant_id, plan_key, plan_version, catalog_version, status,
        period_start, period_end, trial_ends_at, cancelled_at
      ) values (
        ${subscription.id ?? randomUUID()}::uuid, ${context.tenantId}::uuid,
        ${subscription.planKey}, ${subscription.planVersion},
        ${subscription.catalogVersion}, ${subscription.status},
        ${subscription.periodStart}::timestamptz, ${subscription.periodEnd}::timestamptz,
        ${subscription.trialEndsAt}::timestamptz, ${subscription.cancelledAt}::timestamptz
      )
      on conflict (tenant_id) do update set
        plan_key = excluded.plan_key,
        plan_version = excluded.plan_version,
        catalog_version = excluded.catalog_version,
        status = excluded.status,
        period_start = excluded.period_start,
        period_end = excluded.period_end,
        trial_ends_at = excluded.trial_ends_at,
        cancelled_at = excluded.cancelled_at
      returning id, plan_key, plan_version, catalog_version, status,
                period_start, period_end, trial_ends_at, cancelled_at`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new Error('Subscription upsert returned no row');
    return subscriptionFromRow(row);
  }

  public async liveInvoiceIdForPeriodIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<string | null> {
    const result = await sql<{ id: string }>`
      select id from billing.invoices
      where tenant_id = ${context.tenantId}::uuid
        and period_start = ${periodStart.toISOString()}::timestamptz
        and period_end = ${periodEnd.toISOString()}::timestamptz
        and status <> 'void'
      limit 1`.execute(transaction);
    return result.rows[0]?.id ?? null;
  }

  public async createInvoice(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      id: string;
      subscriptionId: string;
      plan: PlanDefinition;
      periodStart: Date;
      periodEnd: Date;
      draft: InvoiceDraft;
    },
  ): Promise<InvoiceRecord> {
    const sequence = await sql<{ assigned: string }>`
      insert into billing.invoice_sequences (tenant_id, next_number)
      values (${context.tenantId}::uuid, 2)
      on conflict (tenant_id) do update
        set next_number = billing.invoice_sequences.next_number + 1
      returning (next_number - 1)::text as assigned`.execute(transaction);
    const number = invoiceNumber(Number(sequence.rows[0]?.assigned ?? 0));
    await sql`
      insert into billing.invoices (
        id, tenant_id, subscription_id, invoice_number, status, plan_key,
        plan_version, catalog_version, currency, period_start, period_end,
        total_minor, created_by_user_id
      ) values (
        ${input.id}::uuid, ${context.tenantId}::uuid, ${input.subscriptionId}::uuid,
        ${number}, 'draft', ${input.plan.key}, ${input.plan.version},
        ${PLAN_CATALOG_VERSION}, ${input.draft.currency},
        ${input.periodStart.toISOString()}::timestamptz,
        ${input.periodEnd.toISOString()}::timestamptz,
        ${input.draft.totalMinor}, ${context.actorId}::uuid
      )`.execute(transaction);
    for (const [position, line] of input.draft.lines.entries()) {
      await sql`
        insert into billing.invoice_lines (
          tenant_id, invoice_id, kind, meter_key, description, quantity,
          unit_price_minor, amount_minor, currency, position
        ) values (
          ${context.tenantId}::uuid, ${input.id}::uuid, ${line.kind},
          ${line.meterKey}, ${line.description}, ${line.quantity},
          ${line.unitPriceMinor}, ${line.amountMinor}, ${line.currency}, ${position}
        )`.execute(transaction);
    }
    const created = await this.invoiceIn(transaction, context, input.id);
    if (!created) throw new Error('Invoice creation returned no row');
    return created;
  }

  public async updateInvoiceStatus(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    invoiceId: string,
    status: InvoiceStatus,
    paymentReference: string | null,
  ): Promise<InvoiceRecord> {
    await sql`
      update billing.invoices set
        status = ${status},
        issued_at = case when ${status} = 'issued' then now() else issued_at end,
        paid_at = case when ${status} = 'paid' then now() else paid_at end,
        voided_at = case when ${status} = 'void' then now() else voided_at end,
        payment_reference = coalesce(${paymentReference}, payment_reference)
      where tenant_id = ${context.tenantId}::uuid and id = ${invoiceId}::uuid`.execute(transaction);
    const updated = await this.invoiceIn(transaction, context, invoiceId);
    if (!updated) throw new BillingError('invoice_not_found', 'Invoice was not found');
    return updated;
  }

  public async recordQuotaWarnings(
    context: TenantRequestContext,
    warnings: readonly QuotaWarning[],
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      for (const warning of warnings) {
        await sql`
          insert into platform.outbox_events (
            tenant_id, event_type, source, correlation_id, causation_id,
            actor_type, actor_id, resource_type, resource_id, data, dedupe_key
          ) values (
            ${context.tenantId}::uuid, 'billing.quota.warning', 'billing',
            ${context.correlationId}, ${context.requestId}, ${context.actorType},
            ${context.actorId}::uuid, 'billing.subscription', ${context.tenantId},
            ${JSON.stringify(warning)}::jsonb,
            ${quotaWarningDedupeKey(
              warning.meterKey,
              new Date(warning.periodStart),
              warning.threshold,
            )}
          )
          on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
      }
    });
  }
}
