/**
 * Billing / Metering commercial core (workstream 14, first increment).
 *
 * Pure, typed plan catalog + quota/invoice math + state machines. The
 * catalog is versioned in code: a plan's price, quotas and overage policy
 * only ever change by publishing a new catalog version, and every stored
 * subscription/invoice records the catalog + plan version it was priced
 * under, so historical invoices stay reproducible.
 *
 * Money is always integer minor units with an explicit currency; amounts
 * of different currencies are never added together. Usage quantities come
 * from the canonical usage ledger (platform.usage_records); this package
 * never invents usage.
 *
 * Payment collection is deliberately not modelled here: no payment
 * provider is integrated, and an invoice reaching `paid` records a manual
 * confirmation (with an optional external reference), never a charge.
 */

export type BillingErrorCode =
  | 'unknown_plan'
  | 'quota_exceeded'
  | 'subscription_cancelled'
  | 'invalid_transition'
  | 'invoice_not_found'
  | 'invoice_exists'
  | 'currency_mismatch'
  | 'permission_denied'
  | 'invalid_input';

export class BillingError extends Error {
  public constructor(
    public readonly code: BillingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

/** What happens when a meter passes its included quantity in a period. */
export type OveragePolicy = 'allow_overage' | 'hard_stop';

export interface MeterQuota {
  meterKey: string;
  unit: string;
  labelEn: string;
  labelAr: string;
  /** Included quantity per period; null means unlimited. */
  includedQuantity: number | null;
  /** Charge per unit above the included quantity, minor units of the plan currency. */
  overagePriceMinor: number | null;
  policy: OveragePolicy;
}

export interface PlanDefinition {
  key: string;
  version: number;
  nameEn: string;
  nameAr: string;
  /** Monthly plan fee in minor units of `currency`. */
  priceMinor: number;
  currency: string;
  periodMonths: number;
  features: Readonly<Record<string, boolean>>;
  quotas: readonly MeterQuota[];
}

export const PLAN_CATALOG_VERSION = 1;

/** Plan a tenant is on before any billing command creates a subscription. */
export const DEFAULT_TRIAL_PLAN_KEY = 'starter';

function quota(
  meterKey: string,
  unit: string,
  labelEn: string,
  labelAr: string,
  includedQuantity: number | null,
  overagePriceMinor: number | null,
  policy: OveragePolicy,
): MeterQuota {
  return { meterKey, unit, labelEn, labelAr, includedQuantity, overagePriceMinor, policy };
}

/**
 * Catalog v1. Prices are the platform's configured list prices in USD;
 * changing them means publishing catalog v2, never editing v1 in place
 * once subscriptions reference it.
 */
export const PLAN_CATALOG: readonly PlanDefinition[] = [
  {
    key: 'starter',
    version: 1,
    nameEn: 'Starter',
    nameAr: 'الأساسية',
    priceMinor: 4900,
    currency: 'USD',
    periodMonths: 1,
    features: {
      campaigns: true,
      ai_operators: true,
      custom_data: true,
      analytics: true,
      api_access: false,
      priority_support: false,
    },
    quotas: [
      quota(
        'ai.operator.run',
        'run',
        'AI operator runs',
        'تشغيلات المشغّل الذكي',
        200,
        5,
        'hard_stop',
      ),
      quota(
        'ai.tool.call',
        'call',
        'AI tool calls',
        'استدعاءات أدوات الذكاء',
        1000,
        1,
        'allow_overage',
      ),
      quota(
        'campaigns.recipient.queued',
        'recipient',
        'Campaign recipients',
        'مستلمو الحملات',
        1000,
        2,
        'hard_stop',
      ),
      quota('automation.run', 'run', 'Automation runs', 'تشغيلات الأتمتة', 500, 1, 'allow_overage'),
      quota(
        'messaging.provider_message.accepted',
        'message',
        'Provider messages',
        'رسائل المزوّد',
        1000,
        3,
        'hard_stop',
      ),
    ],
  },
  {
    key: 'growth',
    version: 1,
    nameEn: 'Growth',
    nameAr: 'النمو',
    priceMinor: 14900,
    currency: 'USD',
    periodMonths: 1,
    features: {
      campaigns: true,
      ai_operators: true,
      custom_data: true,
      analytics: true,
      api_access: true,
      priority_support: false,
    },
    quotas: [
      quota(
        'ai.operator.run',
        'run',
        'AI operator runs',
        'تشغيلات المشغّل الذكي',
        1000,
        4,
        'allow_overage',
      ),
      quota(
        'ai.tool.call',
        'call',
        'AI tool calls',
        'استدعاءات أدوات الذكاء',
        5000,
        1,
        'allow_overage',
      ),
      quota(
        'campaigns.recipient.queued',
        'recipient',
        'Campaign recipients',
        'مستلمو الحملات',
        10000,
        2,
        'allow_overage',
      ),
      quota(
        'automation.run',
        'run',
        'Automation runs',
        'تشغيلات الأتمتة',
        3000,
        1,
        'allow_overage',
      ),
      quota(
        'messaging.provider_message.accepted',
        'message',
        'Provider messages',
        'رسائل المزوّد',
        10000,
        3,
        'allow_overage',
      ),
    ],
  },
  {
    key: 'scale',
    version: 1,
    nameEn: 'Scale',
    nameAr: 'التوسّع',
    priceMinor: 39900,
    currency: 'USD',
    periodMonths: 1,
    features: {
      campaigns: true,
      ai_operators: true,
      custom_data: true,
      analytics: true,
      api_access: true,
      priority_support: true,
    },
    quotas: [
      quota(
        'ai.operator.run',
        'run',
        'AI operator runs',
        'تشغيلات المشغّل الذكي',
        5000,
        3,
        'allow_overage',
      ),
      quota(
        'ai.tool.call',
        'call',
        'AI tool calls',
        'استدعاءات أدوات الذكاء',
        25000,
        1,
        'allow_overage',
      ),
      quota(
        'campaigns.recipient.queued',
        'recipient',
        'Campaign recipients',
        'مستلمو الحملات',
        50000,
        1,
        'allow_overage',
      ),
      quota(
        'automation.run',
        'run',
        'Automation runs',
        'تشغيلات الأتمتة',
        15000,
        1,
        'allow_overage',
      ),
      quota(
        'messaging.provider_message.accepted',
        'message',
        'Provider messages',
        'رسائل المزوّد',
        50000,
        2,
        'allow_overage',
      ),
    ],
  },
];

export function resolvePlan(key: string): PlanDefinition {
  const plan = PLAN_CATALOG.find((candidate) => candidate.key === key);
  if (!plan) throw new BillingError('unknown_plan', `Unknown plan "${key}"`);
  return plan;
}

export function planQuota(plan: PlanDefinition, meterKey: string): MeterQuota | undefined {
  return plan.quotas.find((candidate) => candidate.meterKey === meterKey);
}

export function planHasFeature(plan: PlanDefinition, feature: string): boolean {
  return plan.features[feature] === true;
}

/* ------------------------------------------------------------------ */
/* Subscription + invoice state machines                               */
/* ------------------------------------------------------------------ */

export type SubscriptionStatus = 'trial' | 'active' | 'past_due' | 'cancelled';

const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionStatus, readonly SubscriptionStatus[]>
> = {
  trial: ['active', 'cancelled'],
  active: ['past_due', 'cancelled'],
  past_due: ['active', 'cancelled'],
  cancelled: ['active'],
};

export function assertSubscriptionTransition(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): void {
  if (from === to) return;
  if (!SUBSCRIPTION_TRANSITIONS[from].includes(to))
    throw new BillingError('invalid_transition', `Subscription cannot move from ${from} to ${to}`);
}

export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';

const INVOICE_TRANSITIONS: Readonly<Record<InvoiceStatus, readonly InvoiceStatus[]>> = {
  draft: ['issued', 'void'],
  issued: ['paid', 'void'],
  paid: [],
  void: [],
};

export function assertInvoiceTransition(from: InvoiceStatus, to: InvoiceStatus): void {
  if (!INVOICE_TRANSITIONS[from].includes(to))
    throw new BillingError('invalid_transition', `Invoice cannot move from ${from} to ${to}`);
}

/* ------------------------------------------------------------------ */
/* Periods                                                             */
/* ------------------------------------------------------------------ */

/** Calendar-month period (UTC) containing `now`; the implicit trial period. */
export function calendarMonthPeriod(now: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

export function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

/**
 * Rolls a stored period forward by whole plan periods until it contains
 * `now`, so a subscription nobody touched still has a current period.
 * The stored row is only rewritten by the next billing command.
 */
export function rollPeriodForward(
  start: Date,
  end: Date,
  periodMonths: number,
  now: Date,
): { start: Date; end: Date } {
  let rolledStart = start;
  let rolledEnd = end;
  let guard = 0;
  while (rolledEnd <= now && guard < 240) {
    rolledStart = rolledEnd;
    rolledEnd = addMonths(rolledEnd, periodMonths);
    guard += 1;
  }
  return { start: rolledStart, end: rolledEnd };
}

/* ------------------------------------------------------------------ */
/* Quota evaluation                                                    */
/* ------------------------------------------------------------------ */

export type QuotaState = 'within' | 'overage' | 'blocked';

export interface QuotaDecision {
  meterKey: string;
  allowed: boolean;
  state: QuotaState;
  usedQuantity: number;
  requestedQuantity: number;
  projectedQuantity: number;
  includedQuantity: number | null;
  /** Quantity above the included amount after this request. */
  overageQuantity: number;
  /** Projected usage as a percent of included; null when unlimited. */
  percentUsed: number | null;
  policy: OveragePolicy;
  /** Warning thresholds (80 / 100) this request crosses for the first time. */
  warningsCrossed: readonly number[];
}

export const QUOTA_WARNING_THRESHOLDS = [80, 100] as const;

export function evaluateQuota(
  meterQuota: MeterQuota,
  usedQuantity: number,
  requestedQuantity: number,
): QuotaDecision {
  if (!(requestedQuantity > 0))
    throw new BillingError('invalid_input', 'Quota check quantity must be positive');
  const projected = usedQuantity + requestedQuantity;
  const included = meterQuota.includedQuantity;
  if (included === null) {
    return {
      meterKey: meterQuota.meterKey,
      allowed: true,
      state: 'within',
      usedQuantity,
      requestedQuantity,
      projectedQuantity: projected,
      includedQuantity: null,
      overageQuantity: 0,
      percentUsed: null,
      policy: meterQuota.policy,
      warningsCrossed: [],
    };
  }
  const overageQuantity = Math.max(0, projected - included);
  const blocked = overageQuantity > 0 && meterQuota.policy === 'hard_stop';
  const warningsCrossed = QUOTA_WARNING_THRESHOLDS.filter((threshold) => {
    const line = (included * threshold) / 100;
    return usedQuantity < line && projected >= line;
  });
  return {
    meterKey: meterQuota.meterKey,
    allowed: !blocked,
    state: blocked ? 'blocked' : overageQuantity > 0 ? 'overage' : 'within',
    usedQuantity,
    requestedQuantity,
    projectedQuantity: projected,
    includedQuantity: included,
    overageQuantity,
    percentUsed: included === 0 ? 100 : (projected / included) * 100,
    policy: meterQuota.policy,
    warningsCrossed,
  };
}

/** Plain-language hard-stop message; never a silent drop. */
export function quotaExceededMessage(plan: PlanDefinition, decision: QuotaDecision): string {
  const meterQuota = planQuota(plan, decision.meterKey);
  const label = meterQuota?.labelEn ?? decision.meterKey;
  return (
    `Your ${plan.nameEn} plan includes ${String(decision.includedQuantity)} ${label.toLowerCase()} ` +
    `per period and this period is already at ${String(decision.usedQuantity)}. ` +
    'Upgrade the plan in Billing to continue.'
  );
}

/** Deterministic outbox dedupe key: one warning per meter/period/threshold. */
export function quotaWarningDedupeKey(
  meterKey: string,
  periodStart: Date,
  threshold: number,
): string {
  return `billing.quota.warning:${meterKey}:${periodStart.toISOString()}:${String(threshold)}`;
}

/* ------------------------------------------------------------------ */
/* Invoice math                                                        */
/* ------------------------------------------------------------------ */

export interface InvoiceLineDraft {
  kind: 'plan_fee' | 'overage';
  meterKey: string | null;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  amountMinor: number;
  currency: string;
}

export interface InvoiceDraft {
  currency: string;
  lines: readonly InvoiceLineDraft[];
  totalMinor: number;
}

/**
 * Builds invoice lines from the plan fee plus metered overage for one
 * period. `usageByMeter` is the summed canonical usage quantity per
 * meter in the period. A trial subscription's plan fee is waived (a
 * zero line, stated plainly); overage is still charged. Fractional
 * quantities round half-up to the nearest minor unit; integer meters
 * are exact. Every line carries the plan currency — a line in any other
 * currency is a hard error, never converted or mixed.
 */
export function buildInvoiceDraft(input: {
  plan: PlanDefinition;
  subscriptionStatus: SubscriptionStatus;
  usageByMeter: Readonly<Record<string, number>>;
}): InvoiceDraft {
  const { plan } = input;
  const trial = input.subscriptionStatus === 'trial';
  const lines: InvoiceLineDraft[] = [
    {
      kind: 'plan_fee',
      meterKey: null,
      description: trial
        ? `${plan.nameEn} plan (trial — fee waived)`
        : `${plan.nameEn} plan, monthly fee`,
      quantity: 1,
      unitPriceMinor: trial ? 0 : plan.priceMinor,
      amountMinor: trial ? 0 : plan.priceMinor,
      currency: plan.currency,
    },
  ];
  for (const meterQuota of plan.quotas) {
    if (meterQuota.includedQuantity === null || meterQuota.overagePriceMinor === null) continue;
    const used = input.usageByMeter[meterQuota.meterKey] ?? 0;
    const overage = Math.max(0, used - meterQuota.includedQuantity);
    if (overage <= 0) continue;
    lines.push({
      kind: 'overage',
      meterKey: meterQuota.meterKey,
      description:
        `${meterQuota.labelEn}: ${String(overage)} ${meterQuota.unit} over the ` +
        `${String(meterQuota.includedQuantity)} included`,
      quantity: overage,
      unitPriceMinor: meterQuota.overagePriceMinor,
      amountMinor: Math.round(overage * meterQuota.overagePriceMinor),
      currency: plan.currency,
    });
  }
  return { currency: plan.currency, lines, totalMinor: sumInvoiceLines(lines, plan.currency) };
}

export function sumInvoiceLines(lines: readonly InvoiceLineDraft[], currency: string): number {
  let total = 0;
  for (const line of lines) {
    if (line.currency !== currency)
      throw new BillingError(
        'currency_mismatch',
        `Invoice line currency ${line.currency} does not match invoice currency ${currency}`,
      );
    if (!Number.isInteger(line.amountMinor) || line.amountMinor < 0)
      throw new BillingError('invalid_input', 'Invoice line amount must be a non-negative integer');
    total += line.amountMinor;
  }
  return total;
}

/** `INV-000001` style, unique per tenant via the tenant sequence. */
export function invoiceNumber(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1)
    throw new BillingError('invalid_input', 'Invoice sequence must be a positive integer');
  return `INV-${String(sequence).padStart(6, '0')}`;
}

/**
 * Exact major-unit decimal string for a minor-unit amount, for the usage
 * ledger's numeric estimated_cost column (platform convention: 100 minor
 * units per major unit, as analytics already assumes).
 */
export function minorToMajorDecimal(minor: number): string {
  if (!Number.isInteger(minor))
    throw new BillingError('invalid_input', 'Minor-unit amount must be an integer');
  const sign = minor < 0 ? '-' : '';
  const absolute = Math.abs(minor);
  const major = Math.floor(absolute / 100);
  const remainder = String(absolute % 100).padStart(2, '0');
  return `${sign}${String(major)}.${remainder}`;
}
