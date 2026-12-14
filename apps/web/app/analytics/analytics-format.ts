/* Plain words for analytics: formatting only, never invented numbers. */

import { formatMoneyMinor as formatMoney, formatNumber, type Locale } from '../i18n/locale';
import { translate, type MessageKey } from '../i18n/messages';

export interface MetricView {
  key: string;
  category: string;
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  unit: 'count' | 'minutes' | 'percent' | 'money_minor';
  estimate: boolean;
  total: number | null;
  previousTotal: number | null;
  deltaPercent: number | null;
  sampleSize: number;
  byCurrency: readonly {
    currency: string;
    totalMinor: number;
    previousTotalMinor: number;
    sampleSize: number;
    deltaPercent: number | null;
  }[];
  series: readonly { bucketStart: string; value: number | null; sampleSize: number }[];
}

export const PERIOD_OPTIONS = ['7', '30', '90'] as const;

export type PeriodDays = 7 | 30 | 90;

export function parsePeriod(value: string | undefined): PeriodDays {
  return value === '7' ? 7 : value === '90' ? 90 : 30;
}

/** UTC date-aligned [from, to) ending tomorrow, matching the API default. */
export function periodRange(
  period: PeriodDays,
  now: Date,
): { from: string; to: string; granularity: 'day' | 'week' } {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const from = new Date(to.getTime() - period * 86_400_000);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    granularity: period === 90 ? 'week' : 'day',
  };
}

export function formatMoneyMinor(locale: Locale, amountMinor: number, currency: string): string {
  return formatMoney(locale, amountMinor, currency);
}

export function formatCount(locale: Locale, value: number): string {
  return formatNumber(locale, value);
}

/** Headline value, or an honest "no data" instead of a fabricated zero. */
export function formatMetricTotal(locale: Locale, metric: MetricView): string {
  if (metric.unit === 'money_minor') {
    const withData = metric.byCurrency.filter((entry) => entry.sampleSize > 0);
    if (withData.length === 0) return translate(locale, 'analytics.noData');
    return withData
      .map((entry) => formatMoneyMinor(locale, entry.totalMinor, entry.currency))
      .join(' · ');
  }
  if (metric.total === null) return translate(locale, 'analytics.noData');
  if (metric.unit === 'minutes')
    return translate(locale, 'analytics.minutes', {
      value: metric.total.toFixed(metric.total < 10 ? 1 : 0),
    });
  if (metric.unit === 'percent') return `${metric.total.toFixed(1)}%`;
  return formatCount(locale, metric.total);
}

export function formatDelta(locale: Locale, deltaPercent: number | null): string {
  if (deltaPercent === null) return translate(locale, 'analytics.deltaNone');
  if (deltaPercent === 0) return translate(locale, 'analytics.deltaSame');
  return translate(locale, 'analytics.deltaVs', {
    arrow: deltaPercent > 0 ? '▲' : '▼',
    value: Math.abs(deltaPercent).toFixed(1),
  });
}

const CATEGORY_KEYS: Record<string, MessageKey> = {
  support: 'analytics.category.support',
  campaigns: 'analytics.category.campaigns',
  commerce: 'analytics.category.commerce',
  recovery_sales: 'analytics.category.recovery_sales',
  automation_ai: 'analytics.category.automation_ai',
  shipping: 'analytics.category.shipping',
};

/** Category label in the active locale; unknown API categories shown as-is. */
export function categoryLabel(locale: Locale, category: string): string {
  const key = CATEGORY_KEYS[category];
  return key ? translate(locale, key) : category;
}

/** Bar heights as percentages of the largest bucket; null stays a gap. */
export function barHeights(
  series: readonly { value: number | null }[],
): readonly (number | null)[] {
  const max = Math.max(0, ...series.map((point) => point.value ?? 0));
  return series.map((point) =>
    point.value === null ? null : max === 0 ? 0 : Math.round((point.value / max) * 100),
  );
}
