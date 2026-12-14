import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnalyticsError,
  METRIC_DEFINITIONS,
  parseAnalyticsQuery,
  type MetricBucketRow,
  type MetricDefinition,
} from '@platform/analytics';
import type { TenantRequestContext } from '@platform/command-execution';
import { createDatabase, destroyDatabase, type PlatformDatabase } from '@platform/database';
import {
  AnalyticsService,
  buildOverviewMetricsQuery,
  METRIC_QUERY_SPECS,
  summarizeUsage,
  type AnalyticsStore,
  type RoiRawLines,
  type UsageMeterRow,
} from './analytics.service.js';

const TENANT_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const TENANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const NOW = new Date('2026-12-14T08:00:00.000Z');
const QUERY = { from: '2026-12-01', to: '2026-12-08', granularity: 'day' } as const;

function context(tenantId: string): TenantRequestContext {
  return {
    tenantId,
    actorId: 'aaaaaaaa-0000-0000-0000-000000000999',
    subject: 'member-1',
    requestId: 'request-1',
    correlationId: 'correlation-1',
    actorType: 'USER',
    permissions: ['analytics.read'],
  };
}

function bucket(
  day: string,
  valueSum: number,
  extra: Partial<MetricBucketRow> = {},
): MetricBucketRow {
  return {
    bucketStart: new Date(`${day}T00:00:00.000Z`),
    period: 'current',
    valueSum,
    sampleSize: valueSum,
    ...extra,
  };
}

/**
 * Fixture store keyed by tenant: proves the service passes the caller's
 * tenant through and never mixes another tenant's rows into a result.
 * (SQL-level isolation is the explicit tenant predicate + RLS; live proof
 * is owed to CI with a real database.)
 */
class FixtureStore implements AnalyticsStore {
  public readonly seenTenants: string[] = [];

  public constructor(
    private readonly rowsByTenant: ReadonlyMap<
      string,
      ReadonlyMap<string, readonly MetricBucketRow[]>
    >,
    private readonly usageRows: readonly UsageMeterRow[] = [],
    private readonly roi: RoiRawLines = {
      costLines: [],
      outcomeLines: [],
      uncostedUsageRecords: 0,
    },
  ) {}

  public metricRows(
    ctx: TenantRequestContext,
    definition: MetricDefinition,
  ): Promise<readonly MetricBucketRow[]> {
    this.seenTenants.push(ctx.tenantId);
    return Promise.resolve(this.rowsByTenant.get(ctx.tenantId)?.get(definition.key) ?? []);
  }

  public overviewData(ctx: TenantRequestContext) {
    this.seenTenants.push(ctx.tenantId);
    return Promise.resolve({
      rowsByKey: this.rowsByTenant.get(ctx.tenantId) ?? new Map(),
      usageRows: this.usageRows,
      roi: this.roi,
    });
  }

  public roiLines(ctx: TenantRequestContext): Promise<RoiRawLines> {
    this.seenTenants.push(ctx.tenantId);
    return Promise.resolve(this.roi);
  }
}

function service(store: AnalyticsStore): AnalyticsService {
  return new AnalyticsService({} as PlatformDatabase, store, () => NOW);
}

void describe('analytics query registry', () => {
  void it('has exactly one grounded SQL spec per metric definition', () => {
    assert.deepEqual(
      Object.keys(METRIC_QUERY_SPECS).sort(),
      METRIC_DEFINITIONS.map((definition) => definition.key).sort(),
    );
    for (const definition of METRIC_DEFINITIONS) {
      const spec = METRIC_QUERY_SPECS[definition.key];
      assert.ok(spec, definition.key);
      assert.equal(spec.table, definition.source, definition.key);
      assert.ok(spec.tenantColumn.includes('tenant_id'), definition.key);
      if (definition.unit === 'money_minor') assert.ok(spec.currency, definition.key);
    }
  });
});

void describe('AnalyticsService.overview', () => {
  void it('aggregates fixture rows exactly and compares to the previous period', async () => {
    const store = new FixtureStore(
      new Map([
        [
          TENANT_A,
          new Map<string, readonly MetricBucketRow[]>([
            [
              'orders.placed',
              [
                bucket('2026-12-01', 2),
                bucket('2026-12-02', 3),
                bucket('2026-11-25', 10, { period: 'previous' }),
              ],
            ],
            [
              'orders.value',
              [
                bucket('2026-12-01', 100_00, { sampleSize: 2, currency: 'EGP' }),
                bucket('2026-11-25', 50_00, { period: 'previous', sampleSize: 1, currency: 'EGP' }),
              ],
            ],
          ]),
        ],
      ]),
    );
    const overview = await service(store).overview(context(TENANT_A), QUERY);
    assert.equal(overview.range.timezone, 'UTC');
    assert.equal(overview.range.previousFrom, '2026-11-24T00:00:00.000Z');
    assert.equal(overview.metrics.length, METRIC_DEFINITIONS.length);

    const placed = overview.metrics.find((metric) => metric.key === 'orders.placed');
    assert.ok(placed);
    assert.equal(placed.total, 5);
    assert.equal(placed.previousTotal, 10);
    assert.equal(placed.deltaPercent, -50);
    assert.deepEqual(
      placed.series.map((point) => point.value),
      [2, 3, 0, 0, 0, 0, 0],
    );

    const value = overview.metrics.find((metric) => metric.key === 'orders.value');
    assert.ok(value);
    assert.equal(value.total, 100_00);
    assert.equal(value.deltaPercent, 100);

    // Metrics with no fixture rows: counts are recorded zeros, averages null.
    const tickets = overview.metrics.find((metric) => metric.key === 'tickets.created');
    assert.ok(tickets);
    assert.equal(tickets.total, 0);
    const firstResponse = overview.metrics.find(
      (metric) => metric.key === 'tickets.first_response_minutes',
    );
    assert.ok(firstResponse);
    assert.equal(firstResponse.total, null);
    assert.equal(overview.roi.status, 'insufficient_data');
  });

  void it('never mixes another tenant rows into the caller result', async () => {
    const store = new FixtureStore(
      new Map([
        [TENANT_A, new Map([['orders.placed', [bucket('2026-12-01', 1)]]])],
        [TENANT_B, new Map([['orders.placed', [bucket('2026-12-01', 999)]]])],
      ]),
    );
    const overviewA = await service(store).overview(context(TENANT_A), QUERY);
    assert.equal(overviewA.metrics.find((metric) => metric.key === 'orders.placed')?.total, 1);
    const metricB = await service(store).metric(context(TENANT_B), 'orders.placed', QUERY);
    assert.equal(metricB.metric.total, 999);
    assert.deepEqual(store.seenTenants, [TENANT_A, TENANT_B]);
  });

  void it('rejects bad ranges and unknown metrics', async () => {
    const store = new FixtureStore(new Map());
    await assert.rejects(
      service(store).overview(context(TENANT_A), { from: '2026-12-08', to: '2026-12-01' }),
      (error: unknown) => error instanceof AnalyticsError && error.code === 'invalid_range',
    );
    await assert.rejects(
      service(store).overview(context(TENANT_A), { ...QUERY, granularity: 'hour' }),
      (error: unknown) => error instanceof AnalyticsError && error.code === 'invalid_granularity',
    );
    await assert.rejects(
      service(store).metric(context(TENANT_A), 'campaigns.replied', QUERY),
      (error: unknown) => error instanceof AnalyticsError && error.code === 'unknown_metric',
    );
  });
});

void describe('summarizeUsage', () => {
  void it('groups quantity and recorded cost by meter without inventing cost', () => {
    const rows: UsageMeterRow[] = [
      {
        meterKey: 'ai.operator.run',
        unit: 'run',
        period: 'current',
        quantity: 12,
        recordCount: 12,
        currency: null,
        costState: 'NONE',
        costMajor: null,
      },
      {
        meterKey: 'ai.operator.run',
        unit: 'run',
        period: 'previous',
        quantity: 6,
        recordCount: 6,
        currency: null,
        costState: 'NONE',
        costMajor: null,
      },
      {
        meterKey: 'messaging.provider_message.accepted',
        unit: 'message',
        period: 'current',
        quantity: 100,
        recordCount: 100,
        currency: 'EGP',
        costState: 'ESTIMATED',
        costMajor: 12.345,
      },
    ];
    const summary = summarizeUsage(rows);
    assert.equal(summary.length, 2);
    const operator = summary.find((entry) => entry.meterKey === 'ai.operator.run');
    assert.ok(operator);
    assert.equal(operator.quantity, 12);
    assert.equal(operator.deltaPercent, 100);
    assert.deepEqual(operator.costByCurrency, []);
    const messaging = summary.find(
      (entry) => entry.meterKey === 'messaging.provider_message.accepted',
    );
    assert.ok(messaging);
    assert.deepEqual(messaging.costByCurrency, [
      { currency: 'EGP', estimatedMinor: 1235, finalizedMinor: 0 },
    ]);
  });
});

void describe('AnalyticsService.roi', () => {
  void it('returns insufficient_data, not a ratio, when cost is missing', async () => {
    const store = new FixtureStore(new Map(), [], {
      costLines: [],
      outcomeLines: [
        {
          source: 'attributed_orders_union',
          labelEn: 'Attributed order value',
          currency: 'EGP',
          amountMinor: 500_00,
          recordCount: 5,
        },
      ],
      uncostedUsageRecords: 42,
    });
    const { roi } = await service(store).roi(context(TENANT_A), QUERY);
    assert.equal(roi.status, 'insufficient_data');
    assert.equal(roi.byCurrency.length, 0);
    assert.equal(roi.uncostedUsageRecords, 42);
    assert.ok(roi.reasons[0]?.includes('No recorded cost'));
  });
});

void describe('overview metrics query (queue item 21)', () => {
  void it('compiles all metric branches into one UNION ALL round trip', async () => {
    // Compile-only: createDatabase does not connect until a query runs,
    // and compile() never touches the network. Live execution proof is
    // owed to CI with a real database, same as the rest of this store.
    const database = createDatabase('postgres://unused:unused@127.0.0.1:1/unused');
    try {
      const range = parseAnalyticsQuery(QUERY, NOW);
      const compiled = buildOverviewMetricsQuery(context(TENANT_A), range).compile(database);
      const branches = compiled.sql.split(' union all ').length;
      assert.equal(branches, METRIC_DEFINITIONS.length);
      assert.ok(compiled.sql.includes('as metric_key'));
      // Tenant is a bound parameter in every branch, never interpolated.
      assert.ok(!compiled.sql.includes(TENANT_A));
      assert.equal(
        compiled.parameters.filter((parameter) => parameter === TENANT_A).length,
        METRIC_DEFINITIONS.length,
      );
      for (const definition of METRIC_DEFINITIONS)
        assert.ok(compiled.parameters.includes(definition.key), definition.key);
    } finally {
      await destroyDatabase(database);
    }
  });
});
