/**
 * Analytics / ROI foundation (workstream 13, first increment).
 *
 * Pure definitions and math only — no database, no invented numbers. Every
 * metric below is grounded in a table/column that already exists and is
 * written by a shipped module; the API layer aggregates those rows directly
 * (tenant predicate + RLS) and this package turns bucket rows into totals,
 * previous-period deltas and ROI states.
 *
 * Honesty rules enforced here:
 * - A count with no rows is a real recorded zero.
 * - An average/rate/money metric with no sample is `null` ("no data
 *   recorded"), never a fabricated zero.
 * - Money is never summed across currencies: multi-currency results carry a
 *   per-currency breakdown and a null headline total.
 * - ROI returns `insufficient_data` with plain reasons instead of a ratio
 *   whenever cost or attributed outcome data is missing or currencies do
 *   not line up. Estimates are labelled as estimates with their method.
 */

export type Granularity = 'day' | 'week' | 'month';
export const GRANULARITIES: readonly Granularity[] = ['day', 'week', 'month'];

export type MetricCategory =
  | 'support'
  | 'campaigns'
  | 'commerce'
  | 'recovery_sales'
  | 'automation_ai'
  | 'shipping';

export type MetricAggregation = 'count' | 'sum' | 'average' | 'rate';
export type MetricUnit = 'count' | 'minutes' | 'percent' | 'money_minor';

export interface MetricDefinition {
  /** Stable key; never reused for a different meaning. */
  key: string;
  /** Bump when the meaning changes incompatibly; old key stays readable. */
  version: number;
  category: MetricCategory;
  nameEn: string;
  nameAr: string;
  /** Plain-words explanation of exactly what is counted. */
  descriptionEn: string;
  /** Source of truth: table.column the aggregation reads. */
  source: string;
  /** Timestamp column that places a row inside the window. */
  timestampField: string;
  aggregation: MetricAggregation;
  unit: MetricUnit;
  /** True when the value is an estimate, not a finalized amount. */
  estimate: boolean;
}

function define(definition: MetricDefinition): MetricDefinition {
  return definition;
}

/**
 * Core metric set. Only metrics whose source data is actually recorded by
 * shipped modules are listed. Deliberately excluded (see docs/ANALYTICS.md):
 * campaign replies (no reply timestamp is recorded), conversation
 * first-response time (only tickets record first_response_at), hours saved
 * and revenue uplift (no defensible method yet).
 */
export const METRIC_DEFINITIONS: readonly MetricDefinition[] = [
  define({
    key: 'conversations.started',
    version: 1,
    category: 'support',
    nameEn: 'Conversations started',
    nameAr: 'محادثات بدأت',
    descriptionEn: 'New conversations created in the period, all channels.',
    source: 'messaging.conversations',
    timestampField: 'created_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'messages.inbound',
    version: 1,
    category: 'support',
    nameEn: 'Messages received',
    nameAr: 'رسائل واردة',
    descriptionEn: 'Inbound customer messages recorded in the period.',
    source: 'messaging.messages',
    timestampField: 'sent_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'messages.outbound',
    version: 1,
    category: 'support',
    nameEn: 'Messages sent',
    nameAr: 'رسائل مرسلة',
    descriptionEn: 'Outbound messages recorded in the period (human, AI and system).',
    source: 'messaging.messages',
    timestampField: 'sent_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'tickets.created',
    version: 1,
    category: 'support',
    nameEn: 'Tickets opened',
    nameAr: 'تذاكر فُتحت',
    descriptionEn: 'Support tickets created in the period.',
    source: 'tickets.records',
    timestampField: 'created_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'tickets.resolved',
    version: 1,
    category: 'support',
    nameEn: 'Tickets resolved',
    nameAr: 'تذاكر تم حلها',
    descriptionEn: 'Tickets whose resolution time falls in the period.',
    source: 'tickets.records',
    timestampField: 'resolved_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'tickets.first_response_minutes',
    version: 1,
    category: 'support',
    nameEn: 'Average first response',
    nameAr: 'متوسط أول رد',
    descriptionEn:
      'Average minutes from ticket creation to first response, for tickets first answered in the period. Tickets only — conversations do not record a first-response time.',
    source: 'tickets.records',
    timestampField: 'first_response_at',
    aggregation: 'average',
    unit: 'minutes',
    estimate: false,
  }),
  define({
    key: 'tickets.sla_met_rate',
    version: 1,
    category: 'support',
    nameEn: 'SLA met rate',
    nameAr: 'نسبة الالتزام بالاتفاقية',
    descriptionEn:
      'Share of SLA outcomes recorded in the period that were met (first-response and resolution), out of met plus breached.',
    source: 'tickets.sla_events',
    timestampField: 'occurred_at',
    aggregation: 'rate',
    unit: 'percent',
    estimate: false,
  }),
  define({
    key: 'campaigns.sent',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign messages sent',
    nameAr: 'رسائل حملات أُرسلت',
    descriptionEn: 'Campaign recipients whose send time falls in the period.',
    source: 'campaigns.recipients',
    timestampField: 'sent_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.delivered',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign messages delivered',
    nameAr: 'رسائل حملات وصلت',
    descriptionEn: 'Campaign recipients whose delivery time falls in the period.',
    source: 'campaigns.recipients',
    timestampField: 'delivered_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.read',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign messages read',
    nameAr: 'رسائل حملات قُرئت',
    descriptionEn: 'Campaign recipients whose read time falls in the period.',
    source: 'campaigns.recipients',
    timestampField: 'read_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.clicked',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign clicks',
    nameAr: 'نقرات الحملات',
    descriptionEn:
      'Recorded campaign click events in the period. Provider click receipts are not ingested yet, so this can legitimately be zero.',
    source: 'campaigns.recipient_events',
    timestampField: 'occurred_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.failed',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign sends failed',
    nameAr: 'إرسالات حملات فشلت',
    descriptionEn: 'Campaign recipients whose failure time falls in the period.',
    source: 'campaigns.recipients',
    timestampField: 'failed_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.converted_orders',
    version: 1,
    category: 'campaigns',
    nameEn: 'Orders attributed to campaigns',
    nameAr: 'طلبات منسوبة للحملات',
    descriptionEn:
      'Distinct orders with a recorded campaign attribution in the period. Attribution method is the one stored on each attribution row.',
    source: 'campaigns.attributions',
    timestampField: 'attributed_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'campaigns.attributed_value',
    version: 1,
    category: 'campaigns',
    nameEn: 'Campaign-attributed order value',
    nameAr: 'قيمة الطلبات المنسوبة للحملات',
    descriptionEn: 'Sum of attributed value recorded on campaign attributions in the period.',
    source: 'campaigns.attributions',
    timestampField: 'attributed_at',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: false,
  }),
  define({
    key: 'orders.placed',
    version: 1,
    category: 'commerce',
    nameEn: 'Orders placed',
    nameAr: 'طلبات تمت',
    descriptionEn:
      'Orders placed in the period, excluding drafts. Cancelled orders are included here and also counted separately.',
    source: 'commerce.orders',
    timestampField: 'placed_at (fallback created_at)',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'orders.cancelled',
    version: 1,
    category: 'commerce',
    nameEn: 'Orders cancelled',
    nameAr: 'طلبات أُلغيت',
    descriptionEn: 'Orders whose cancellation time falls in the period.',
    source: 'commerce.orders',
    timestampField: 'cancelled_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'orders.value',
    version: 1,
    category: 'commerce',
    nameEn: 'Order value',
    nameAr: 'قيمة الطلبات',
    descriptionEn:
      'Total value of confirmed or closed orders placed in the period. Draft, pending and cancelled orders are excluded; this is order value, not collected cash.',
    source: 'commerce.orders',
    timestampField: 'placed_at (fallback created_at)',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: false,
  }),
  define({
    key: 'refunds.value',
    version: 1,
    category: 'commerce',
    nameEn: 'Refunds paid',
    nameAr: 'مبالغ مستردة',
    descriptionEn: 'Value of refunds that succeeded in the period.',
    source: 'returns.refunds',
    timestampField: 'processed_at',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: false,
  }),
  define({
    key: 'recovery.recovered',
    version: 1,
    category: 'recovery_sales',
    nameEn: 'Orders recovered',
    nameAr: 'طلبات تم استرجاعها',
    descriptionEn: 'Recovery opportunities marked recovered in the period.',
    source: 'recovery.opportunities',
    timestampField: 'recovered_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'recovery.recovered_value',
    version: 1,
    category: 'recovery_sales',
    nameEn: 'Recovered order value',
    nameAr: 'قيمة الطلبات المسترجعة',
    descriptionEn: 'Recovered value recorded on recovery opportunities recovered in the period.',
    source: 'recovery.opportunities',
    timestampField: 'recovered_at',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: false,
  }),
  define({
    key: 'sales.won',
    version: 1,
    category: 'recovery_sales',
    nameEn: 'Deals won',
    nameAr: 'صفقات رابحة',
    descriptionEn: 'Sales opportunities marked won in the period.',
    source: 'sales.opportunities',
    timestampField: 'closed_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'sales.won_value',
    version: 1,
    category: 'recovery_sales',
    nameEn: 'Won deal value',
    nameAr: 'قيمة الصفقات الرابحة',
    descriptionEn:
      'Expected value recorded on opportunities won in the period. This is the recorded deal value, not invoiced revenue.',
    source: 'sales.opportunities',
    timestampField: 'closed_at',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: false,
  }),
  define({
    key: 'automation.runs',
    version: 1,
    category: 'automation_ai',
    nameEn: 'Automation runs',
    nameAr: 'تشغيلات الأتمتة',
    descriptionEn: 'Automation runs started in the period.',
    source: 'automation.runs',
    timestampField: 'started_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'automation.success_rate',
    version: 1,
    category: 'automation_ai',
    nameEn: 'Automation success rate',
    nameAr: 'نسبة نجاح الأتمتة',
    descriptionEn:
      'Share of automation runs finished in the period that completed, out of completed plus failed plus cancelled.',
    source: 'automation.runs',
    timestampField: 'finished_at',
    aggregation: 'rate',
    unit: 'percent',
    estimate: false,
  }),
  define({
    key: 'ai.operator_runs',
    version: 1,
    category: 'automation_ai',
    nameEn: 'AI operator runs',
    nameAr: 'تشغيلات مشغّلي الذكاء الاصطناعي',
    descriptionEn: 'AI operator runs recorded in the period, all outcomes.',
    source: 'ai.operator_runs',
    timestampField: 'created_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'ai.operator_handed_over',
    version: 1,
    category: 'automation_ai',
    nameEn: 'AI handovers to a person',
    nameAr: 'تحويلات الذكاء الاصطناعي لشخص',
    descriptionEn: 'AI operator runs that handed over to a person in the period.',
    source: 'ai.operator_runs',
    timestampField: 'created_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
  define({
    key: 'ai.operator_estimated_cost',
    version: 1,
    category: 'automation_ai',
    nameEn: 'AI operator cost (estimate)',
    nameAr: 'تكلفة مشغّلي الذكاء الاصطناعي (تقدير)',
    descriptionEn:
      'Estimated model cost recorded on AI operator runs in the period. Runs without a recorded cost are not counted here.',
    source: 'ai.operator_runs',
    timestampField: 'created_at',
    aggregation: 'sum',
    unit: 'money_minor',
    estimate: true,
  }),
  define({
    key: 'shipping.delivered',
    version: 1,
    category: 'shipping',
    nameEn: 'Shipments delivered',
    nameAr: 'شحنات تم توصيلها',
    descriptionEn: 'Shipments whose delivery time falls in the period.',
    source: 'shipping.shipments',
    timestampField: 'delivered_at',
    aggregation: 'count',
    unit: 'count',
    estimate: false,
  }),
];

export function metricDefinition(key: string): MetricDefinition | null {
  return METRIC_DEFINITIONS.find((definition) => definition.key === key) ?? null;
}

const KEY_PART_PATTERN = /^[a-z][a-z0-9_]*$/;

function isMetricKey(key: string): boolean {
  const parts = key.split('.');
  return parts.length >= 2 && parts.every((part) => KEY_PART_PATTERN.test(part));
}
const CATEGORIES: readonly string[] = [
  'support',
  'campaigns',
  'commerce',
  'recovery_sales',
  'automation_ai',
  'shipping',
];

/** Structural validation so a bad definition can never ship silently. */
export function validateMetricDefinitions(
  definitions: readonly MetricDefinition[],
): readonly string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const definition of definitions) {
    const label = definition.key || '(missing key)';
    if (!isMetricKey(definition.key)) errors.push(`${label}: key must be dotted snake_case`);
    if (seen.has(definition.key)) errors.push(`${label}: duplicate key`);
    seen.add(definition.key);
    if (!Number.isInteger(definition.version) || definition.version < 1)
      errors.push(`${label}: version must be a positive integer`);
    if (!CATEGORIES.includes(definition.category)) errors.push(`${label}: unknown category`);
    if (!definition.nameEn.trim()) errors.push(`${label}: English name is required`);
    if (!definition.nameAr.trim()) errors.push(`${label}: Arabic name is required`);
    if (!definition.descriptionEn.trim()) errors.push(`${label}: description is required`);
    if (!/^[a-z_]+\.[a-z_]+$/.test(definition.source))
      errors.push(`${label}: source must be schema.table`);
    if (!definition.timestampField.trim()) errors.push(`${label}: timestamp field is required`);
    if (definition.aggregation === 'rate' && definition.unit !== 'percent')
      errors.push(`${label}: rate metrics must use percent`);
    if (definition.aggregation === 'average' && definition.unit === 'count')
      errors.push(`${label}: average metrics cannot use count unit`);
    if (definition.unit === 'money_minor' && definition.aggregation !== 'sum')
      errors.push(`${label}: money metrics must sum minor units`);
    if (definition.unit === 'percent' && definition.aggregation !== 'rate')
      errors.push(`${label}: percent metrics must be rates`);
  }
  return errors;
}

export class AnalyticsError extends Error {
  public constructor(
    public readonly code: 'invalid_range' | 'invalid_granularity' | 'unknown_metric',
    message: string,
  ) {
    super(message);
    this.name = 'AnalyticsError';
  }
}

export interface AnalyticsRange {
  /** Inclusive start, exclusive end. All bucketing is UTC. */
  from: Date;
  to: Date;
  /** Same-length window immediately before `from`. */
  previousFrom: Date;
  previousTo: Date;
  granularity: Granularity;
}

export const MAX_RANGE_DAYS = 366;
export const MAX_DAY_GRANULARITY_DAYS = 92;
const DAY_MS = 86_400_000;

const TIMEZONE_SUFFIX_PATTERN = /[+-]\d{2}:\d{2}$/;

function isIsoTimestamp(value: string): boolean {
  // YYYY-MM-DDTHH:MM[:SS[.fff]](Z|+HH:MM|-HH:MM), checked structurally so
  // Date.parse leniency (e.g. missing timezone) cannot slip through.
  if (value.length < 17 || value.charAt(10) !== 'T') return false;
  const datePart = value.slice(0, 10);
  const timePart = value.slice(11);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return false;
  const hasTimezone = timePart.endsWith('Z') || TIMEZONE_SUFFIX_PATTERN.test(timePart);
  if (!hasTimezone) return false;
  const clock = timePart.replace(/Z$/, '').replace(TIMEZONE_SUFFIX_PATTERN, '');
  const hoursMinutes = clock.slice(0, 5);
  const secondsAndFraction = clock.slice(5);
  if (!/^\d{2}:\d{2}$/.test(hoursMinutes)) return false;
  if (secondsAndFraction === '') return true;
  const [seconds, fraction] = secondsAndFraction.split('.');
  if (!seconds || !/^:\d{2}$/.test(seconds)) return false;
  return fraction === undefined || /^\d{1,3}$/.test(fraction);
}

function parseInstant(value: string, field: string): Date {
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    // Reject impossible calendar dates (2026-02-30 rolls over in Date.UTC).
    if (
      parsed.getUTCFullYear() !== Number(year) ||
      parsed.getUTCMonth() !== Number(month) - 1 ||
      parsed.getUTCDate() !== Number(day)
    )
      throw new AnalyticsError('invalid_range', `${field} is not a real calendar date`);
    return parsed;
  }
  if (!isIsoTimestamp(trimmed))
    throw new AnalyticsError(
      'invalid_range',
      `${field} must be a date (YYYY-MM-DD) or an ISO timestamp with timezone`,
    );
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime()))
    throw new AnalyticsError('invalid_range', `${field} is not a valid timestamp`);
  return parsed;
}

export interface AnalyticsQueryInput {
  from?: string | undefined;
  to?: string | undefined;
  granularity?: string | undefined;
}

/**
 * Strict range parsing. Defaults: last 30 days ending tomorrow (UTC,
 * date-aligned) and a granularity that keeps the bucket count readable.
 * Anything malformed, inverted, or over the bounds is an error — never a
 * silently corrected range.
 */
export function parseAnalyticsQuery(input: AnalyticsQueryInput, now: Date): AnalyticsRange {
  if ((input.from === undefined) !== (input.to === undefined))
    throw new AnalyticsError('invalid_range', 'from and to must be given together');

  let from: Date;
  let to: Date;
  if (input.from === undefined || input.to === undefined) {
    to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    from = new Date(to.getTime() - 30 * DAY_MS);
  } else {
    from = parseInstant(input.from, 'from');
    to = parseInstant(input.to, 'to');
  }
  if (from.getTime() >= to.getTime())
    throw new AnalyticsError('invalid_range', 'from must be before to');
  const rangeMs = to.getTime() - from.getTime();
  if (rangeMs > MAX_RANGE_DAYS * DAY_MS)
    throw new AnalyticsError(
      'invalid_range',
      `range must be at most ${String(MAX_RANGE_DAYS)} days`,
    );

  let granularity: Granularity;
  if (input.granularity === undefined) {
    granularity = rangeMs <= 31 * DAY_MS ? 'day' : rangeMs <= 120 * DAY_MS ? 'week' : 'month';
  } else if ((GRANULARITIES as readonly string[]).includes(input.granularity)) {
    granularity = input.granularity as Granularity;
  } else {
    throw new AnalyticsError(
      'invalid_granularity',
      `granularity must be one of ${GRANULARITIES.join(', ')}`,
    );
  }
  if (granularity === 'day' && rangeMs > MAX_DAY_GRANULARITY_DAYS * DAY_MS)
    throw new AnalyticsError(
      'invalid_granularity',
      `day granularity is limited to ${String(MAX_DAY_GRANULARITY_DAYS)} days; use week or month`,
    );

  return {
    from,
    to,
    previousFrom: new Date(from.getTime() - rangeMs),
    previousTo: from,
    granularity,
  };
}

/** UTC bucket start containing `instant` (weeks start Monday, like Postgres). */
export function bucketStart(instant: Date, granularity: Granularity): Date {
  const year = instant.getUTCFullYear();
  const month = instant.getUTCMonth();
  const day = instant.getUTCDate();
  if (granularity === 'month') return new Date(Date.UTC(year, month, 1));
  const date = new Date(Date.UTC(year, month, day));
  if (granularity === 'week') {
    const mondayOffset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - mondayOffset);
  }
  return date;
}

function nextBucket(start: Date, granularity: Granularity): Date {
  if (granularity === 'month')
    return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return new Date(start.getTime() + (granularity === 'week' ? 7 : 1) * DAY_MS);
}

/** Every bucket start intersecting [from, to), in order. */
export function bucketStarts(range: AnalyticsRange): readonly Date[] {
  const starts: Date[] = [];
  let current = bucketStart(range.from, range.granularity);
  while (current.getTime() < range.to.getTime()) {
    starts.push(current);
    current = nextBucket(current, range.granularity);
  }
  return starts;
}

/**
 * One aggregated row from the database. `valueSum` is the numerator sum
 * (count, minor units, minutes, or rate numerator); `sampleSize` is the
 * denominator (rows counted). Money rows carry their currency.
 */
export interface MetricBucketRow {
  bucketStart: Date;
  period: 'current' | 'previous';
  valueSum: number;
  sampleSize: number;
  currency?: string | undefined;
}

export interface MetricSeriesPoint {
  bucketStart: string;
  /** Null when the bucket has no sample for average/rate/money metrics. */
  value: number | null;
  sampleSize: number;
}

export interface CurrencyTotal {
  currency: string;
  totalMinor: number;
  previousTotalMinor: number;
  sampleSize: number;
  previousSampleSize: number;
  deltaPercent: number | null;
}

export interface MetricResult {
  key: string;
  version: number;
  category: MetricCategory;
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  source: string;
  aggregation: MetricAggregation;
  unit: MetricUnit;
  estimate: boolean;
  /**
   * Headline total. Null when there is no sample (average/rate), no money
   * rows, or money spans several currencies (see byCurrency).
   */
  total: number | null;
  previousTotal: number | null;
  /** Null when the previous period is zero/absent and current is not. */
  deltaPercent: number | null;
  sampleSize: number;
  previousSampleSize: number;
  /** Money metrics only; empty for other units. */
  byCurrency: readonly CurrencyTotal[];
  /** Current-period buckets, zero/null-filled. Money series is single-currency only. */
  series: readonly MetricSeriesPoint[];
}

export function deltaPercent(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

function aggregateValue(
  definition: MetricDefinition,
  valueSum: number,
  sampleSize: number,
): number | null {
  switch (definition.aggregation) {
    case 'count':
    case 'sum':
      return valueSum;
    case 'average':
      return sampleSize > 0 ? valueSum / sampleSize : null;
    case 'rate':
      return sampleSize > 0 ? (valueSum / sampleSize) * 100 : null;
  }
}

export function summarizeMetric(
  definition: MetricDefinition,
  rows: readonly MetricBucketRow[],
  range: AnalyticsRange,
): MetricResult {
  const isMoney = definition.unit === 'money_minor';
  const current = rows.filter((row) => row.period === 'current');
  const previous = rows.filter((row) => row.period === 'previous');
  const sum = (list: readonly MetricBucketRow[]) =>
    list.reduce(
      (acc, row) => ({
        valueSum: acc.valueSum + row.valueSum,
        sampleSize: acc.sampleSize + row.sampleSize,
      }),
      { valueSum: 0, sampleSize: 0 },
    );
  const currentTotals = sum(current);
  const previousTotals = sum(previous);

  const byCurrency: CurrencyTotal[] = [];
  if (isMoney) {
    const currencies = new Set<string>();
    for (const row of rows) if (row.currency) currencies.add(row.currency);
    for (const currency of [...currencies].sort()) {
      const cur = sum(current.filter((row) => row.currency === currency));
      const prev = sum(previous.filter((row) => row.currency === currency));
      byCurrency.push({
        currency,
        totalMinor: cur.valueSum,
        previousTotalMinor: prev.valueSum,
        sampleSize: cur.sampleSize,
        previousSampleSize: prev.sampleSize,
        deltaPercent: deltaPercent(
          cur.sampleSize > 0 ? cur.valueSum : null,
          prev.sampleSize > 0 ? prev.valueSum : null,
        ),
      });
    }
  }

  let total: number | null;
  let previousTotal: number | null;
  if (isMoney) {
    // Headline only when exactly one currency has current rows; the
    // previous headline must be that same currency to stay comparable.
    const currentCurrencies = byCurrency.filter((entry) => entry.sampleSize > 0);
    if (currentCurrencies.length === 1) {
      const only = currentCurrencies[0] as CurrencyTotal;
      total = only.totalMinor;
      previousTotal = only.previousSampleSize > 0 ? only.previousTotalMinor : null;
    } else {
      total = null;
      previousTotal = null;
    }
  } else {
    total = aggregateValue(definition, currentTotals.valueSum, currentTotals.sampleSize);
    previousTotal = aggregateValue(definition, previousTotals.valueSum, previousTotals.sampleSize);
    // A count/sum with no rows is a recorded zero, including previous.
    if (definition.aggregation === 'count' || definition.aggregation === 'sum') {
      total = currentTotals.valueSum;
      previousTotal = previousTotals.valueSum;
    }
  }

  const starts = bucketStarts(range);
  const seriesCurrency =
    isMoney && byCurrency.filter((entry) => entry.sampleSize > 0).length === 1
      ? (byCurrency.find((entry) => entry.sampleSize > 0) as CurrencyTotal).currency
      : null;
  const series = starts.map((start) => {
    const bucketRows = current.filter(
      (row) =>
        bucketStart(row.bucketStart, range.granularity).getTime() === start.getTime() &&
        (!isMoney || row.currency === seriesCurrency),
    );
    const bucketTotals = sum(bucketRows);
    let value = aggregateValue(definition, bucketTotals.valueSum, bucketTotals.sampleSize);
    if (isMoney && seriesCurrency === null) value = null;
    if (isMoney && bucketTotals.sampleSize === 0) value = null;
    // Sample size counts every currency in the bucket even when the money
    // value itself cannot be shown as one number.
    const allBucketRows = current.filter(
      (row) => bucketStart(row.bucketStart, range.granularity).getTime() === start.getTime(),
    );
    return {
      bucketStart: start.toISOString(),
      value,
      sampleSize: isMoney ? sum(allBucketRows).sampleSize : bucketTotals.sampleSize,
    };
  });

  return {
    key: definition.key,
    version: definition.version,
    category: definition.category,
    nameEn: definition.nameEn,
    nameAr: definition.nameAr,
    descriptionEn: definition.descriptionEn,
    source: definition.source,
    aggregation: definition.aggregation,
    unit: definition.unit,
    estimate: definition.estimate,
    total,
    previousTotal,
    deltaPercent: deltaPercent(total, previousTotal),
    sampleSize: currentTotals.sampleSize,
    previousSampleSize: previousTotals.sampleSize,
    byCurrency,
    series,
  };
}

/* ------------------------------------------------------------------ ROI */

export interface RoiCostLine {
  /** e.g. 'usage_ledger', 'ai_operator_estimate', 'campaign_recipient_estimate' */
  source: string;
  labelEn: string;
  currency: string;
  amountMinor: number;
  /** True when this line is an estimate rather than a finalized amount. */
  estimate: boolean;
  recordCount: number;
}

export interface RoiOutcomeLine {
  /** e.g. 'attributed_orders_union', 'order_value', 'campaign_attributed' */
  source: string;
  labelEn: string;
  currency: string;
  amountMinor: number;
  recordCount: number;
}

export interface RoiCurrencyResult {
  currency: string;
  totalCostMinor: number;
  attributedValueMinor: number;
  netMinor: number;
  /** Attributed value divided by recorded cost; null when cost is zero. */
  valuePerCost: number | null;
}

export interface RoiResult {
  status: 'ok' | 'insufficient_data';
  /** Plain reasons a ratio is not shown; empty when status is ok. */
  reasons: readonly string[];
  /** Method statement, always present so numbers are never bare claims. */
  methodEn: string;
  costLines: readonly RoiCostLine[];
  outcomeLines: readonly RoiOutcomeLine[];
  /** Usage records in the period with no recorded cost at all. */
  uncostedUsageRecords: number;
  /** Per-currency results only where cost and attributed value both exist. */
  byCurrency: readonly RoiCurrencyResult[];
}

export const ROI_METHOD_EN =
  'Cost is the sum of recorded cost lines (usage-ledger cost, AI operator estimated cost, and configured campaign recipient cost); these sources do not write into each other today, and estimate lines are labelled. ' +
  'Attributed value is the order value of distinct orders that have a recorded campaign attribution or a recorded recovery in the period, so the same order is never counted twice. ' +
  'Order value, campaign-attributed value, recovered value and won-deal value are shown separately and are never added together, because they overlap. ' +
  'No hours-saved or revenue-uplift claim is made.';

export function computeRoi(input: {
  costLines: readonly RoiCostLine[];
  outcomeLines: readonly RoiOutcomeLine[];
  uncostedUsageRecords: number;
}): RoiResult {
  const reasons: string[] = [];
  const costByCurrency = new Map<string, number>();
  for (const line of input.costLines) {
    if (line.recordCount > 0)
      costByCurrency.set(
        line.currency,
        (costByCurrency.get(line.currency) ?? 0) + line.amountMinor,
      );
  }
  const attributed = input.outcomeLines.filter(
    (line) => line.source === 'attributed_orders_union' && line.recordCount > 0,
  );
  const attributedByCurrency = new Map<string, number>();
  for (const line of attributed)
    attributedByCurrency.set(
      line.currency,
      (attributedByCurrency.get(line.currency) ?? 0) + line.amountMinor,
    );

  const hasCost = [...costByCurrency.values()].some((amount) => amount > 0);
  const hasAttributed = attributed.length > 0;
  if (!hasCost)
    reasons.push(
      'No recorded cost in this period yet, so there is nothing to compare outcomes against.',
    );
  if (!hasAttributed)
    reasons.push('No orders with a recorded campaign attribution or recovery in this period yet.');

  const byCurrency: RoiCurrencyResult[] = [];
  for (const [currency, attributedValueMinor] of [...attributedByCurrency.entries()].sort()) {
    const totalCostMinor = costByCurrency.get(currency);
    if (totalCostMinor === undefined || totalCostMinor <= 0) continue;
    byCurrency.push({
      currency,
      totalCostMinor,
      attributedValueMinor,
      netMinor: attributedValueMinor - totalCostMinor,
      valuePerCost: attributedValueMinor / totalCostMinor,
    });
  }
  if (hasCost && hasAttributed && byCurrency.length === 0)
    reasons.push(
      'Recorded cost and attributed order value are in different currencies, so they are not combined.',
    );

  return {
    status: byCurrency.length > 0 ? 'ok' : 'insufficient_data',
    reasons,
    methodEn: ROI_METHOD_EN,
    costLines: input.costLines,
    outcomeLines: input.outcomeLines,
    uncostedUsageRecords: input.uncostedUsageRecords,
    byCurrency,
  };
}
