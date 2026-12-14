import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnalyticsError,
  METRIC_DEFINITIONS,
  bucketStart,
  bucketStarts,
  computeRoi,
  deltaPercent,
  metricDefinition,
  parseAnalyticsQuery,
  summarizeMetric,
  validateMetricDefinitions,
  type MetricBucketRow,
  type MetricDefinition,
} from './core.js';

const NOW = new Date('2026-12-14T08:00:00.000Z');

void describe('metric definitions', () => {
  void it('ships a valid, grounded core set with EN and AR names', () => {
    assert.deepEqual(validateMetricDefinitions(METRIC_DEFINITIONS), []);
    assert.ok(METRIC_DEFINITIONS.length >= 20);
    for (const definition of METRIC_DEFINITIONS) {
      assert.ok(definition.nameAr.trim().length > 0, definition.key);
      assert.equal(definition.version, 1, definition.key);
    }
  });

  void it('rejects duplicate keys, missing Arabic names and unit mismatches', () => {
    const base = METRIC_DEFINITIONS[0] as MetricDefinition;
    const broken: MetricDefinition[] = [
      base,
      { ...base },
      { ...base, key: 'tickets.broken', nameAr: ' ' },
      { ...base, key: 'tickets.rate', aggregation: 'rate', unit: 'count' },
      { ...base, key: 'Bad Key' },
    ];
    const errors = validateMetricDefinitions(broken);
    assert.ok(errors.some((error) => error.includes('duplicate')));
    assert.ok(errors.some((error) => error.includes('Arabic')));
    assert.ok(errors.some((error) => error.includes('percent')));
    assert.ok(errors.some((error) => error.includes('dotted snake_case')));
  });

  void it('does not claim metrics with no recorded source', () => {
    // No reply timestamp and no conversation first-response field exist.
    assert.equal(metricDefinition('campaigns.replied'), null);
    assert.equal(metricDefinition('conversations.first_response_minutes'), null);
    assert.equal(metricDefinition('roi.hours_saved'), null);
  });
});

void describe('parseAnalyticsQuery', () => {
  void it('defaults to the last 30 UTC days with day granularity', () => {
    const range = parseAnalyticsQuery({}, NOW);
    assert.equal(range.to.toISOString(), '2026-12-15T00:00:00.000Z');
    assert.equal(range.from.toISOString(), '2026-11-15T00:00:00.000Z');
    assert.equal(range.granularity, 'day');
    assert.equal(range.previousTo.getTime(), range.from.getTime());
    assert.equal(
      range.from.getTime() - range.previousFrom.getTime(),
      range.to.getTime() - range.from.getTime(),
    );
  });

  void it('accepts date-only and timestamp ranges and picks coarser defaults', () => {
    const range = parseAnalyticsQuery({ from: '2026-01-01', to: '2026-07-01' }, NOW);
    assert.equal(range.granularity, 'month');
    const stamped = parseAnalyticsQuery(
      { from: '2026-12-01T00:00:00+02:00', to: '2026-12-08T00:00:00+02:00', granularity: 'week' },
      NOW,
    );
    assert.equal(stamped.from.toISOString(), '2026-11-30T22:00:00.000Z');
    assert.equal(stamped.granularity, 'week');
  });

  void it('rejects bad ranges and granularities instead of correcting them', () => {
    const bad: Parameters<typeof parseAnalyticsQuery>[0][] = [
      { from: '2026-12-01' },
      { to: '2026-12-01' },
      { from: '2026-12-08', to: '2026-12-01' },
      { from: '2026-12-01', to: '2026-12-01' },
      { from: '2026-02-30', to: '2026-03-05' },
      { from: 'not-a-date', to: '2026-03-05' },
      { from: '2026-12-01 10:00', to: '2026-12-08' },
      { from: '2025-01-01', to: '2026-06-01' },
      { from: '2026-01-01', to: '2026-06-01', granularity: 'day' },
      { from: '2026-12-01', to: '2026-12-08', granularity: 'hour' },
      { from: '2026-12-01', to: '2026-12-08', granularity: 'DAY' },
    ];
    for (const input of bad)
      assert.throws(() => parseAnalyticsQuery(input, NOW), AnalyticsError, JSON.stringify(input));
  });
});

void describe('buckets', () => {
  void it('aligns weeks to Monday UTC and months to the first', () => {
    // 2026-12-14 is a Monday.
    assert.equal(
      bucketStart(new Date('2026-12-16T10:00:00Z'), 'week').toISOString(),
      '2026-12-14T00:00:00.000Z',
    );
    assert.equal(
      bucketStart(new Date('2026-12-14T10:00:00Z'), 'month').toISOString(),
      '2026-12-01T00:00:00.000Z',
    );
    const range = parseAnalyticsQuery(
      { from: '2026-12-01', to: '2026-12-08', granularity: 'day' },
      NOW,
    );
    assert.equal(bucketStarts(range).length, 7);
  });
});

function row(partial: Partial<MetricBucketRow>): MetricBucketRow {
  return {
    bucketStart: new Date('2026-12-01T00:00:00.000Z'),
    period: 'current',
    valueSum: 0,
    sampleSize: 0,
    ...partial,
  };
}

void describe('summarizeMetric', () => {
  const range = parseAnalyticsQuery(
    { from: '2026-12-01', to: '2026-12-08', granularity: 'day' },
    NOW,
  );

  void it('totals counts exactly, zero-fills the series and computes delta', () => {
    const definition = metricDefinition('orders.placed') as MetricDefinition;
    const result = summarizeMetric(
      definition,
      [
        row({ bucketStart: new Date('2026-12-01T00:00:00Z'), valueSum: 3, sampleSize: 3 }),
        row({ bucketStart: new Date('2026-12-03T00:00:00Z'), valueSum: 5, sampleSize: 5 }),
        row({
          bucketStart: new Date('2026-11-25T00:00:00Z'),
          period: 'previous',
          valueSum: 4,
          sampleSize: 4,
        }),
      ],
      range,
    );
    assert.equal(result.total, 8);
    assert.equal(result.previousTotal, 4);
    assert.equal(result.deltaPercent, 100);
    assert.equal(result.series.length, 7);
    assert.deepEqual(
      result.series.map((point) => point.value),
      [3, 0, 5, 0, 0, 0, 0],
    );
  });

  void it('reports a recorded zero count but a null average/rate with no sample', () => {
    const count = summarizeMetric(
      metricDefinition('tickets.created') as MetricDefinition,
      [],
      range,
    );
    assert.equal(count.total, 0);
    assert.equal(count.previousTotal, 0);
    assert.equal(count.deltaPercent, 0);

    const average = summarizeMetric(
      metricDefinition('tickets.first_response_minutes') as MetricDefinition,
      [],
      range,
    );
    assert.equal(average.total, null);
    assert.equal(average.deltaPercent, null);
    assert.ok(average.series.every((point) => point.value === null));

    const rate = summarizeMetric(
      metricDefinition('tickets.sla_met_rate') as MetricDefinition,
      [row({ valueSum: 9, sampleSize: 10 })],
      range,
    );
    assert.equal(rate.total, 90);
    assert.equal(rate.sampleSize, 10);
  });

  void it('averages from numerator and sample, not from bucket averages', () => {
    const result = summarizeMetric(
      metricDefinition('tickets.first_response_minutes') as MetricDefinition,
      [
        row({ bucketStart: new Date('2026-12-01T00:00:00Z'), valueSum: 60, sampleSize: 2 }),
        row({ bucketStart: new Date('2026-12-02T00:00:00Z'), valueSum: 10, sampleSize: 1 }),
      ],
      range,
    );
    assert.equal(result.total, 70 / 3);
  });

  void it('never sums money across currencies', () => {
    const definition = metricDefinition('orders.value') as MetricDefinition;
    const multi = summarizeMetric(
      definition,
      [
        row({ valueSum: 100_00, sampleSize: 2, currency: 'EGP' }),
        row({ valueSum: 50_00, sampleSize: 1, currency: 'SAR' }),
        row({ period: 'previous', valueSum: 80_00, sampleSize: 1, currency: 'EGP' }),
      ],
      range,
    );
    assert.equal(multi.total, null);
    assert.equal(multi.byCurrency.length, 2);
    assert.equal(multi.byCurrency[0]?.currency, 'EGP');
    assert.equal(multi.byCurrency[0]?.deltaPercent, 25);
    assert.ok(multi.series.every((point) => point.value === null));
    assert.equal(multi.series[0]?.sampleSize, 3);

    const single = summarizeMetric(
      definition,
      [row({ valueSum: 100_00, sampleSize: 2, currency: 'EGP' })],
      range,
    );
    assert.equal(single.total, 100_00);
    assert.equal(single.previousTotal, null);
    assert.equal(single.deltaPercent, null);
    assert.equal(single.series[0]?.value, 100_00);
    assert.equal(single.series[1]?.value, null);
  });
});

void describe('deltaPercent', () => {
  void it('handles zero and missing previous periods honestly', () => {
    assert.equal(deltaPercent(0, 0), 0);
    assert.equal(deltaPercent(5, 0), null);
    assert.equal(deltaPercent(5, null), null);
    assert.equal(deltaPercent(null, 5), null);
    assert.equal(deltaPercent(75, 100), -25);
  });
});

void describe('computeRoi', () => {
  void it('is insufficient_data with plain reasons when nothing is recorded', () => {
    const roi = computeRoi({ costLines: [], outcomeLines: [], uncostedUsageRecords: 12 });
    assert.equal(roi.status, 'insufficient_data');
    assert.equal(roi.byCurrency.length, 0);
    assert.equal(roi.reasons.length, 2);
    assert.equal(roi.uncostedUsageRecords, 12);
    assert.ok(roi.methodEn.includes('never counted twice'));
  });

  void it('does not combine different currencies', () => {
    const roi = computeRoi({
      costLines: [
        {
          source: 'ai_operator_estimate',
          labelEn: 'AI operator cost (estimate)',
          currency: 'USD',
          amountMinor: 500,
          estimate: true,
          recordCount: 3,
        },
      ],
      outcomeLines: [
        {
          source: 'attributed_orders_union',
          labelEn: 'Attributed order value',
          currency: 'EGP',
          amountMinor: 100_00,
          recordCount: 2,
        },
      ],
      uncostedUsageRecords: 0,
    });
    assert.equal(roi.status, 'insufficient_data');
    assert.ok(roi.reasons.some((reason) => reason.includes('different currencies')));
  });

  void it('computes net and value-per-cost only from recorded lines', () => {
    const roi = computeRoi({
      costLines: [
        {
          source: 'ai_operator_estimate',
          labelEn: 'AI operator cost (estimate)',
          currency: 'EGP',
          amountMinor: 20_00,
          estimate: true,
          recordCount: 4,
        },
        {
          source: 'campaign_recipient_estimate',
          labelEn: 'Campaign recipient cost (configured estimate)',
          currency: 'EGP',
          amountMinor: 30_00,
          estimate: true,
          recordCount: 100,
        },
      ],
      outcomeLines: [
        {
          source: 'attributed_orders_union',
          labelEn: 'Attributed order value',
          currency: 'EGP',
          amountMinor: 500_00,
          recordCount: 5,
        },
        // Overlapping view: must not be added into the ratio.
        {
          source: 'order_value',
          labelEn: 'Order value',
          currency: 'EGP',
          amountMinor: 900_00,
          recordCount: 9,
        },
      ],
      uncostedUsageRecords: 7,
    });
    assert.equal(roi.status, 'ok');
    assert.deepEqual(roi.byCurrency, [
      {
        currency: 'EGP',
        totalCostMinor: 50_00,
        attributedValueMinor: 500_00,
        netMinor: 450_00,
        valuePerCost: 10,
      },
    ]);
  });
});
