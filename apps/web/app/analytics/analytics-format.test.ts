import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  barHeights,
  formatDelta,
  formatMetricTotal,
  formatMoneyMinor,
  parsePeriod,
  periodRange,
  type MetricView,
} from './analytics-format';

function metric(partial: Partial<MetricView>): MetricView {
  return {
    key: 'orders.placed',
    category: 'commerce',
    nameEn: 'Orders placed',
    nameAr: 'طلبات تمت',
    descriptionEn: '',
    unit: 'count',
    estimate: false,
    total: 0,
    previousTotal: 0,
    deltaPercent: 0,
    sampleSize: 0,
    byCurrency: [],
    series: [],
    ...partial,
  };
}

void describe('analytics format', () => {
  void it('parses only the offered periods, defaulting to 30 days', () => {
    assert.equal(parsePeriod('7'), 7);
    assert.equal(parsePeriod('90'), 90);
    assert.equal(parsePeriod('365'), 30);
    assert.equal(parsePeriod(undefined), 30);
  });

  void it('builds UTC date-aligned ranges', () => {
    const range = periodRange(7, new Date('2026-12-14T08:00:00.000Z'));
    assert.deepEqual(range, { from: '2026-12-08', to: '2026-12-15', granularity: 'day' });
    assert.equal(periodRange(90, new Date('2026-12-14T08:00:00.000Z')).granularity, 'week');
  });

  void it('never shows a fabricated zero for missing average or money data', () => {
    assert.equal(formatMetricTotal('en', metric({ total: 0 })), '0');
    assert.equal(
      formatMetricTotal('en', metric({ unit: 'minutes', total: null })),
      'No data recorded',
    );
    assert.equal(
      formatMetricTotal('en', metric({ unit: 'money_minor', total: null, byCurrency: [] })),
      'No data recorded',
    );
    assert.equal(
      formatMetricTotal(
        'en',
        metric({
          unit: 'money_minor',
          total: null,
          byCurrency: [
            {
              currency: 'EGP',
              totalMinor: 100_00,
              previousTotalMinor: 0,
              sampleSize: 2,
              deltaPercent: null,
            },
            {
              currency: 'SAR',
              totalMinor: 50_50,
              previousTotalMinor: 0,
              sampleSize: 1,
              deltaPercent: null,
            },
          ],
        }),
      ),
      'EGP\u00a0100.00 · SAR\u00a050.50',
    );
  });

  void it('formats money, delta and bar heights plainly', () => {
    assert.equal(formatMoneyMinor('en', 123_45, 'EGP'), 'EGP\u00a0123.45');
    assert.equal(formatDelta('en', null), 'No previous period to compare');
    assert.equal(formatDelta('en', 0), 'Same as previous period');
    assert.ok(formatDelta('en', -25).includes('25.0%'));
    assert.deepEqual(barHeights([{ value: 10 }, { value: null }, { value: 5 }, { value: 0 }]), [
      100,
      null,
      50,
      0,
    ]);
    assert.deepEqual(barHeights([{ value: 0 }, { value: 0 }]), [0, 0]);
  });
});
