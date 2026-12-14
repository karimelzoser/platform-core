import {
  AnalyticsError,
  METRIC_DEFINITIONS,
  computeRoi,
  metricDefinition,
  parseAnalyticsQuery,
  summarizeMetric,
  type AnalyticsQueryInput,
  type AnalyticsRange,
  type MetricBucketRow,
  type MetricDefinition,
  type MetricResult,
  type RoiCostLine,
  type RoiOutcomeLine,
  type RoiResult,
} from '@platform/analytics';
import type { TenantRequestContext } from '@platform/command-execution';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';

/**
 * Analytics / ROI (workstream 13, first increment): read-only aggregation
 * over already-recorded operational data. No rollup table in this increment
 * (see docs/ANALYTICS.md for the justification and the index migration);
 * every query carries an explicit tenant predicate and runs inside the
 * tenant transaction, so RLS is a second boundary, not the only one.
 *
 * Reads require analytics.read (enforced in the controller). There are no
 * writes, so no canonical command/audit/outbox path is involved.
 */

export interface UsageMeterSummary {
  meterKey: string;
  unit: string;
  quantity: number;
  previousQuantity: number;
  deltaPercent: number | null;
  recordCount: number;
  /** Recorded cost grouped by currency; empty when no cost was recorded. */
  costByCurrency: readonly {
    currency: string;
    estimatedMinor: number;
    finalizedMinor: number;
  }[];
}

export interface AnalyticsOverview {
  range: {
    from: string;
    to: string;
    previousFrom: string;
    previousTo: string;
    granularity: AnalyticsRange['granularity'];
    timezone: 'UTC';
  };
  metrics: readonly MetricResult[];
  usageByMeter: readonly UsageMeterSummary[];
  roi: RoiResult;
}

export interface RoiRawLines {
  costLines: readonly RoiCostLine[];
  outcomeLines: readonly RoiOutcomeLine[];
  uncostedUsageRecords: number;
}

export interface UsageMeterRow {
  meterKey: string;
  unit: string;
  period: 'current' | 'previous';
  quantity: number;
  recordCount: number;
  currency: string | null;
  costState: string;
  costMajor: number | null;
}

/** Storage port so unit tests can fake persistence without a database. */
export interface AnalyticsStore {
  metricRows(
    context: TenantRequestContext,
    definition: MetricDefinition,
    range: AnalyticsRange,
  ): Promise<readonly MetricBucketRow[]>;
  /** All metrics + usage + ROI inputs in one tenant transaction. */
  overviewData(
    context: TenantRequestContext,
    range: AnalyticsRange,
  ): Promise<{
    rowsByKey: ReadonlyMap<string, readonly MetricBucketRow[]>;
    usageRows: readonly UsageMeterRow[];
    roi: RoiRawLines;
  }>;
  roiLines(context: TenantRequestContext, range: AnalyticsRange): Promise<RoiRawLines>;
}

export class AnalyticsService {
  private readonly store: AnalyticsStore;

  public constructor(
    database: PlatformDatabase,
    store?: AnalyticsStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.store = store ?? new SqlAnalyticsStore(database);
  }

  public definitions(): { definitions: readonly MetricDefinition[] } {
    return { definitions: METRIC_DEFINITIONS };
  }

  public async overview(
    context: TenantRequestContext,
    input: AnalyticsQueryInput,
  ): Promise<AnalyticsOverview> {
    const range = parseAnalyticsQuery(input, this.now());
    const data = await this.store.overviewData(context, range);
    return {
      range: rangeView(range),
      metrics: METRIC_DEFINITIONS.map((definition) =>
        summarizeMetric(definition, data.rowsByKey.get(definition.key) ?? [], range),
      ),
      usageByMeter: summarizeUsage(data.usageRows),
      roi: computeRoi(data.roi),
    };
  }

  public async metric(
    context: TenantRequestContext,
    key: string,
    input: AnalyticsQueryInput,
  ): Promise<{ range: AnalyticsOverview['range']; metric: MetricResult }> {
    const definition = metricDefinition(key);
    if (!definition) throw new AnalyticsError('unknown_metric', `Unknown metric "${key}"`);
    const range = parseAnalyticsQuery(input, this.now());
    const rows = await this.store.metricRows(context, definition, range);
    return { range: rangeView(range), metric: summarizeMetric(definition, rows, range) };
  }

  public async roi(
    context: TenantRequestContext,
    input: AnalyticsQueryInput,
  ): Promise<{ range: AnalyticsOverview['range']; roi: RoiResult }> {
    const range = parseAnalyticsQuery(input, this.now());
    const lines = await this.store.roiLines(context, range);
    return { range: rangeView(range), roi: computeRoi(lines) };
  }
}

function rangeView(range: AnalyticsRange): AnalyticsOverview['range'] {
  return {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    previousFrom: range.previousFrom.toISOString(),
    previousTo: range.previousTo.toISOString(),
    granularity: range.granularity,
    timezone: 'UTC',
  };
}

export function summarizeUsage(rows: readonly UsageMeterRow[]): UsageMeterSummary[] {
  const byMeter = new Map<
    string,
    UsageMeterSummary & { cost: Map<string, { estimatedMinor: number; finalizedMinor: number }> }
  >();
  for (const row of rows) {
    const id = `${row.meterKey}\u0000${row.unit}`;
    let entry = byMeter.get(id);
    if (!entry) {
      entry = {
        meterKey: row.meterKey,
        unit: row.unit,
        quantity: 0,
        previousQuantity: 0,
        deltaPercent: null,
        recordCount: 0,
        costByCurrency: [],
        cost: new Map(),
      };
      byMeter.set(id, entry);
    }
    if (row.period === 'current') {
      entry.quantity += row.quantity;
      entry.recordCount += row.recordCount;
      if (row.currency && row.costMajor !== null) {
        const cost = entry.cost.get(row.currency) ?? { estimatedMinor: 0, finalizedMinor: 0 };
        const minor = Math.round(row.costMajor * 100);
        if (row.costState === 'FINALIZED') cost.finalizedMinor += minor;
        else cost.estimatedMinor += minor;
        entry.cost.set(row.currency, cost);
      }
    } else {
      entry.previousQuantity += row.quantity;
    }
  }
  return [...byMeter.values()]
    .sort((a, b) => a.meterKey.localeCompare(b.meterKey))
    .map(({ cost, ...entry }) => ({
      ...entry,
      deltaPercent:
        entry.previousQuantity === 0
          ? entry.quantity === 0
            ? 0
            : null
          : ((entry.quantity - entry.previousQuantity) / Math.abs(entry.previousQuantity)) * 100,
      costByCurrency: [...cost.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amounts]) => ({ currency, ...amounts })),
    }));
}

/* ------------------------------------------------------------- SQL store */

/**
 * Fixed allowlist: every fragment below is a hardcoded constant keyed by
 * metric key. Caller input only ever reaches SQL as bound parameters
 * (tenant, range, granularity).
 */
interface MetricQuerySpec {
  table: string;
  /** Timestamp expression placing a row in the window. */
  timestamp: string;
  /** Extra WHERE fragment (without tenant/range predicates). */
  filter?: string;
  /** Aggregate producing the numerator sum. */
  valueAggregate: string;
  /** Aggregate producing the sample/denominator count. */
  sampleAggregate: string;
  /** Currency column for money metrics. */
  currency?: string;
  /** Join fragment when the currency/filter lives on a parent row. */
  join?: string;
  /** Qualifier for tenant_id when a join makes it ambiguous. */
  tenantColumn: string;
}

const COUNT_SPEC = {
  valueAggregate: 'count(*)::text',
  sampleAggregate: 'count(*)::int',
} as const;

function moneySpec(amountColumn: string, currencyColumn: string) {
  return {
    valueAggregate: `coalesce(sum(${amountColumn}), 0)::text`,
    sampleAggregate: 'count(*)::int',
    currency: currencyColumn,
  } as const;
}

export const METRIC_QUERY_SPECS: Readonly<Record<string, MetricQuerySpec>> = {
  'conversations.started': {
    table: 'messaging.conversations',
    timestamp: 'created_at',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'messages.inbound': {
    table: 'messaging.messages',
    timestamp: 'sent_at',
    filter: "direction = 'INBOUND'",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'messages.outbound': {
    table: 'messaging.messages',
    timestamp: 'sent_at',
    filter: "direction = 'OUTBOUND'",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'tickets.created': {
    table: 'tickets.records',
    timestamp: 'created_at',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'tickets.resolved': {
    table: 'tickets.records',
    timestamp: 'resolved_at',
    filter: 'resolved_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'tickets.first_response_minutes': {
    table: 'tickets.records',
    timestamp: 'first_response_at',
    filter: 'first_response_at is not null',
    tenantColumn: 'tenant_id',
    valueAggregate:
      'coalesce(sum(extract(epoch from (first_response_at - created_at)) / 60.0), 0)::text',
    sampleAggregate: 'count(*)::int',
  },
  'tickets.sla_met_rate': {
    table: 'tickets.sla_events',
    timestamp: 'occurred_at',
    filter:
      "event_type in ('FIRST_RESPONSE_MET', 'RESOLUTION_MET', 'FIRST_RESPONSE_BREACHED', 'RESOLUTION_BREACHED')",
    tenantColumn: 'tenant_id',
    valueAggregate:
      "count(*) filter (where event_type in ('FIRST_RESPONSE_MET', 'RESOLUTION_MET'))::text",
    sampleAggregate: 'count(*)::int',
  },
  'campaigns.sent': {
    table: 'campaigns.recipients',
    timestamp: 'sent_at',
    filter: 'sent_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'campaigns.delivered': {
    table: 'campaigns.recipients',
    timestamp: 'delivered_at',
    filter: 'delivered_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'campaigns.read': {
    table: 'campaigns.recipients',
    timestamp: 'read_at',
    filter: 'read_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'campaigns.clicked': {
    table: 'campaigns.recipient_events',
    timestamp: 'occurred_at',
    filter: "event_type = 'CLICKED'",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'campaigns.failed': {
    table: 'campaigns.recipients',
    timestamp: 'failed_at',
    filter: 'failed_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'campaigns.converted_orders': {
    table: 'campaigns.attributions',
    timestamp: 'attributed_at',
    tenantColumn: 'tenant_id',
    valueAggregate: 'count(distinct order_id)::text',
    sampleAggregate: 'count(distinct order_id)::int',
  },
  'campaigns.attributed_value': {
    table: 'campaigns.attributions',
    timestamp: 'attributed_at',
    tenantColumn: 'tenant_id',
    ...moneySpec('attributed_value_minor', 'currency_code'),
  },
  'orders.placed': {
    table: 'commerce.orders',
    timestamp: 'coalesce(placed_at, created_at)',
    filter: "status <> 'DRAFT'",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'orders.cancelled': {
    table: 'commerce.orders',
    timestamp: 'cancelled_at',
    filter: 'cancelled_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'orders.value': {
    table: 'commerce.orders',
    timestamp: 'coalesce(placed_at, created_at)',
    filter: "status in ('CONFIRMED', 'CLOSED')",
    tenantColumn: 'tenant_id',
    ...moneySpec('total_minor', 'currency'),
  },
  'refunds.value': {
    table: 'returns.refunds',
    timestamp: 'processed_at',
    filter: "status = 'SUCCEEDED' and processed_at is not null",
    tenantColumn: 'tenant_id',
    ...moneySpec('amount_minor', 'currency'),
  },
  'recovery.recovered': {
    table: 'recovery.opportunities',
    timestamp: 'recovered_at',
    filter: "status = 'RECOVERED' and recovered_at is not null",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'recovery.recovered_value': {
    table: 'recovery.opportunities',
    timestamp: 'recovered_at',
    filter:
      "status = 'RECOVERED' and recovered_at is not null and recovered_value_minor is not null",
    tenantColumn: 'tenant_id',
    ...moneySpec('recovered_value_minor', 'currency'),
  },
  'sales.won': {
    table: 'sales.opportunities',
    timestamp: 'closed_at',
    filter: "status = 'WON' and closed_at is not null",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'sales.won_value': {
    table: 'sales.opportunities',
    timestamp: 'closed_at',
    filter: "status = 'WON' and closed_at is not null",
    tenantColumn: 'tenant_id',
    ...moneySpec('expected_value_minor', 'currency_code'),
  },
  'automation.runs': {
    table: 'automation.runs',
    timestamp: 'started_at',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'automation.success_rate': {
    table: 'automation.runs',
    timestamp: 'finished_at',
    filter: "status in ('COMPLETED', 'FAILED', 'CANCELLED') and finished_at is not null",
    tenantColumn: 'tenant_id',
    valueAggregate: "count(*) filter (where status = 'COMPLETED')::text",
    sampleAggregate: 'count(*)::int',
  },
  'ai.operator_runs': {
    table: 'ai.operator_runs',
    timestamp: 'created_at',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'ai.operator_handed_over': {
    table: 'ai.operator_runs',
    timestamp: 'created_at',
    filter: "status = 'handed_over'",
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
  'ai.operator_estimated_cost': {
    table: 'ai.operator_runs',
    timestamp: 'created_at',
    filter: 'estimated_cost_minor is not null and cost_currency is not null',
    tenantColumn: 'tenant_id',
    ...moneySpec('estimated_cost_minor', 'cost_currency'),
  },
  'shipping.delivered': {
    table: 'shipping.shipments',
    timestamp: 'delivered_at',
    filter: 'delivered_at is not null',
    tenantColumn: 'tenant_id',
    ...COUNT_SPEC,
  },
};

interface MetricRow {
  metric_key: string;
  bucket_start: Date | string;
  period: 'current' | 'previous';
  value_sum: string;
  sample_size: number;
  currency: string | null;
}

function toBucketRow(row: MetricRow): MetricBucketRow {
  return {
    bucketStart: row.bucket_start instanceof Date ? row.bucket_start : new Date(row.bucket_start),
    period: row.period,
    valueSum: Number(row.value_sum),
    sampleSize: Number(row.sample_size),
    ...(row.currency ? { currency: row.currency } : {}),
  };
}

/**
 * One metric's aggregation branch. Every fragment comes from the fixed
 * METRIC_QUERY_SPECS allowlist; caller input only ever reaches SQL as
 * bound parameters (metric key, tenant, range, granularity).
 */
export function metricBranchQuery(
  context: TenantRequestContext,
  definition: MetricDefinition,
  range: AnalyticsRange,
) {
  const spec = METRIC_QUERY_SPECS[definition.key];
  if (!spec) throw new Error(`No analytics query registered for metric "${definition.key}"`);
  const timestamp = sql.raw(spec.timestamp);
  return sql<MetricRow>`
    select
      ${definition.key}::text as metric_key,
      date_trunc(${range.granularity}, ${timestamp}, 'UTC') as bucket_start,
      case when ${timestamp} >= ${range.from.toISOString()}::timestamptz
        then 'current' else 'previous' end as period,
      (${sql.raw(spec.valueAggregate)}) as value_sum,
      (${sql.raw(spec.sampleAggregate)}) as sample_size,
      ${spec.currency ? sql.raw(spec.currency) : sql`null::text`} as currency
    from ${sql.raw(spec.table)}
    ${spec.join ? sql.raw(spec.join) : sql``}
    where ${sql.raw(spec.tenantColumn)} = ${context.tenantId}::uuid
      and ${timestamp} >= ${range.previousFrom.toISOString()}::timestamptz
      and ${timestamp} < ${range.to.toISOString()}::timestamptz
      ${spec.filter ? sql`and ${sql.raw(spec.filter)}` : sql``}
    group by bucket_start, period${spec.currency ? sql`, currency` : sql``}`;
}

/** All metric branches as one UNION ALL query (see overviewData). */
export function buildOverviewMetricsQuery(context: TenantRequestContext, range: AnalyticsRange) {
  return sql<MetricRow>`${sql.join(
    METRIC_DEFINITIONS.map((definition) => metricBranchQuery(context, definition, range)),
    sql` union all `,
  )}`;
}

class SqlAnalyticsStore implements AnalyticsStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async metricRows(
    context: TenantRequestContext,
    definition: MetricDefinition,
    range: AnalyticsRange,
  ): Promise<readonly MetricBucketRow[]> {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.metricRowsIn(transaction, context, definition, range),
    );
  }

  public async overviewData(context: TenantRequestContext, range: AnalyticsRange) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      // Queue item 21: all metric aggregations in ONE round trip.
      // Previously this looped 28 sequential queries inside the tenant
      // transaction; a transaction is a single pooled connection, so
      // Promise.all could not parallelise them (the pg client serialises
      // per connection) and opening 28 tenant transactions would burn
      // the pool and lose the single RLS-context snapshot. A UNION ALL
      // of the same allowlisted branches keeps one connection, one
      // snapshot, and lets PostgreSQL plan/parallelise the scans.
      const result = await buildOverviewMetricsQuery(context, range).execute(transaction);
      const rowsByKey = new Map<string, MetricBucketRow[]>(
        METRIC_DEFINITIONS.map((definition) => [definition.key, []]),
      );
      for (const row of result.rows) rowsByKey.get(row.metric_key)?.push(toBucketRow(row));
      return {
        rowsByKey,
        usageRows: await this.usageRowsIn(transaction, context, range),
        roi: await this.roiLinesIn(transaction, context, range),
      };
    });
  }

  public async roiLines(
    context: TenantRequestContext,
    range: AnalyticsRange,
  ): Promise<RoiRawLines> {
    return withTenantTransaction(this.database, context, (transaction) =>
      this.roiLinesIn(transaction, context, range),
    );
  }

  private async metricRowsIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    definition: MetricDefinition,
    range: AnalyticsRange,
  ): Promise<readonly MetricBucketRow[]> {
    const result = await metricBranchQuery(context, definition, range).execute(transaction);
    return result.rows.map(toBucketRow);
  }

  private async usageRowsIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    range: AnalyticsRange,
  ): Promise<readonly UsageMeterRow[]> {
    const result = await sql<{
      meter_key: string;
      unit: string;
      period: 'current' | 'previous';
      quantity: string;
      record_count: number;
      cost_currency: string | null;
      cost_state: string;
      cost_major: string | null;
    }>`
      select
        meter_key,
        unit,
        case when occurred_at >= ${range.from.toISOString()}::timestamptz
          then 'current' else 'previous' end as period,
        coalesce(sum(quantity), 0)::text as quantity,
        count(*)::int as record_count,
        cost_currency,
        cost_state,
        sum(estimated_cost)::text as cost_major
      from platform.usage_records
      where tenant_id = ${context.tenantId}::uuid
        and occurred_at >= ${range.previousFrom.toISOString()}::timestamptz
        and occurred_at < ${range.to.toISOString()}::timestamptz
      group by meter_key, unit, period, cost_currency, cost_state
      order by meter_key, unit`.execute(transaction);
    return result.rows.map((row) => ({
      meterKey: row.meter_key,
      unit: row.unit,
      period: row.period,
      quantity: Number(row.quantity),
      recordCount: Number(row.record_count),
      currency: row.cost_currency,
      costState: row.cost_state,
      costMajor: row.cost_major === null ? null : Number(row.cost_major),
    }));
  }

  private async roiLinesIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    range: AnalyticsRange,
  ): Promise<RoiRawLines> {
    const tenant = context.tenantId;
    const from = range.from.toISOString();
    const to = range.to.toISOString();
    const costLines: RoiCostLine[] = [];
    const outcomeLines: RoiOutcomeLine[] = [];

    // Usage-ledger cost: estimated_cost is stored in major units.
    // ai.operator.run and campaigns.recipient.queued usage rows now carry
    // the same estimated cost as their dedicated lines below (billing
    // cost closure), so they are excluded here to never double-count.
    const usageCost = await sql<{
      cost_currency: string;
      cost_state: string;
      amount_major: string;
      record_count: number;
    }>`
      select cost_currency, cost_state,
        coalesce(sum(estimated_cost), 0)::text as amount_major,
        count(*)::int as record_count
      from platform.usage_records
      where tenant_id = ${tenant}::uuid
        and occurred_at >= ${from}::timestamptz
        and occurred_at < ${to}::timestamptz
        and estimated_cost is not null
        and cost_currency is not null
        and meter_key not in ('ai.operator.run', 'campaigns.recipient.queued')
      group by cost_currency, cost_state`.execute(transaction);
    for (const row of usageCost.rows)
      costLines.push({
        source:
          row.cost_state === 'FINALIZED' ? 'usage_ledger_finalized' : 'usage_ledger_estimated',
        labelEn:
          row.cost_state === 'FINALIZED'
            ? 'Recorded provider cost (finalized)'
            : 'Recorded provider cost (estimate)',
        currency: row.cost_currency,
        amountMinor: Math.round(Number(row.amount_major) * 100),
        estimate: row.cost_state !== 'FINALIZED',
        recordCount: Number(row.record_count),
      });

    const uncosted = await sql<{ record_count: number }>`
      select count(*)::int as record_count
      from platform.usage_records
      where tenant_id = ${tenant}::uuid
        and occurred_at >= ${from}::timestamptz
        and occurred_at < ${to}::timestamptz
        and estimated_cost is null`.execute(transaction);

    const operatorCost = await sql<{
      cost_currency: string;
      amount_minor: string;
      record_count: number;
    }>`
      select cost_currency,
        coalesce(sum(estimated_cost_minor), 0)::text as amount_minor,
        count(*)::int as record_count
      from ai.operator_runs
      where tenant_id = ${tenant}::uuid
        and created_at >= ${from}::timestamptz
        and created_at < ${to}::timestamptz
        and estimated_cost_minor is not null
        and cost_currency is not null
      group by cost_currency`.execute(transaction);
    for (const row of operatorCost.rows)
      costLines.push({
        source: 'ai_operator_estimate',
        labelEn: 'AI operator cost (estimate)',
        currency: row.cost_currency,
        amountMinor: Number(row.amount_minor),
        estimate: true,
        recordCount: Number(row.record_count),
      });

    // Configured per-recipient campaign cost, frozen onto each recipient at
    // queue time. Zero means "no cost configured", not a free send.
    const campaignCost = await sql<{
      currency_code: string;
      amount_minor: string;
      record_count: number;
    }>`
      select campaign.currency_code,
        coalesce(sum(recipient.provider_cost_minor), 0)::text as amount_minor,
        count(*)::int as record_count
      from campaigns.recipients recipient
      join campaigns.campaigns campaign
        on campaign.tenant_id = recipient.tenant_id
        and campaign.id = recipient.campaign_id
      where recipient.tenant_id = ${tenant}::uuid
        and recipient.sent_at >= ${from}::timestamptz
        and recipient.sent_at < ${to}::timestamptz
        and recipient.provider_cost_minor > 0
      group by campaign.currency_code`.execute(transaction);
    for (const row of campaignCost.rows)
      costLines.push({
        source: 'campaign_recipient_estimate',
        labelEn: 'Campaign recipient cost (configured estimate)',
        currency: row.currency_code,
        amountMinor: Number(row.amount_minor),
        estimate: true,
        recordCount: Number(row.record_count),
      });

    const moneyOutcome = async (
      source: string,
      labelEn: string,
      query: ReturnType<
        typeof sql<{ currency: string; amount_minor: string; record_count: number }>
      >,
    ) => {
      const result = await query.execute(transaction);
      for (const row of result.rows)
        outcomeLines.push({
          source,
          labelEn,
          currency: row.currency,
          amountMinor: Number(row.amount_minor),
          recordCount: Number(row.record_count),
        });
    };

    await moneyOutcome(
      'order_value',
      'Order value (confirmed or closed orders)',
      sql`
        select currency, coalesce(sum(total_minor), 0)::text as amount_minor,
          count(*)::int as record_count
        from commerce.orders
        where tenant_id = ${tenant}::uuid
          and coalesce(placed_at, created_at) >= ${from}::timestamptz
          and coalesce(placed_at, created_at) < ${to}::timestamptz
          and status in ('CONFIRMED', 'CLOSED')
        group by currency`,
    );
    await moneyOutcome(
      'campaign_attributed',
      'Campaign-attributed order value',
      sql`
        select currency_code as currency,
          coalesce(sum(attributed_value_minor), 0)::text as amount_minor,
          count(distinct order_id)::int as record_count
        from campaigns.attributions
        where tenant_id = ${tenant}::uuid
          and attributed_at >= ${from}::timestamptz
          and attributed_at < ${to}::timestamptz
        group by currency_code`,
    );
    await moneyOutcome(
      'recovery_recovered',
      'Recovered order value',
      sql`
        select currency, coalesce(sum(recovered_value_minor), 0)::text as amount_minor,
          count(*)::int as record_count
        from recovery.opportunities
        where tenant_id = ${tenant}::uuid
          and recovered_at >= ${from}::timestamptz
          and recovered_at < ${to}::timestamptz
          and status = 'RECOVERED'
          and recovered_value_minor is not null
        group by currency`,
    );
    await moneyOutcome(
      'sales_won',
      'Won deal value (recorded deal value)',
      sql`
        select currency_code as currency,
          coalesce(sum(expected_value_minor), 0)::text as amount_minor,
          count(*)::int as record_count
        from sales.opportunities
        where tenant_id = ${tenant}::uuid
          and closed_at >= ${from}::timestamptz
          and closed_at < ${to}::timestamptz
          and status = 'WON'
        group by currency_code`,
    );
    // Distinct-order union: an order attributed to a campaign and also
    // recovered is counted once, at its recorded order value.
    await moneyOutcome(
      'attributed_orders_union',
      'Attributed order value (campaign or recovery, each order once)',
      sql`
        with attributed_orders as (
          select order_id from campaigns.attributions
          where tenant_id = ${tenant}::uuid
            and attributed_at >= ${from}::timestamptz
            and attributed_at < ${to}::timestamptz
          union
          select recovered_order_id from recovery.opportunities
          where tenant_id = ${tenant}::uuid
            and recovered_at >= ${from}::timestamptz
            and recovered_at < ${to}::timestamptz
            and status = 'RECOVERED'
            and recovered_order_id is not null
        )
        select orders.currency,
          coalesce(sum(orders.total_minor), 0)::text as amount_minor,
          count(*)::int as record_count
        from attributed_orders
        join commerce.orders orders
          on orders.tenant_id = ${tenant}::uuid
          and orders.id = attributed_orders.order_id
        group by orders.currency`,
    );

    return {
      costLines,
      outcomeLines,
      uncostedUsageRecords: Number(uncosted.rows[0]?.record_count ?? 0),
    };
  }
}
